/**
 * iOS 内置浏览器宿主适配器、SystemHandlers 接线与工具选择/Codemode 单测（IBH-01..05, IOS-BR-01..03）：
 *   - IBH-01：initialize()/dispose() 幂等与 browserTabsChanged 带 count 转发
 *   - IBH-02：webViewHost() 适配（isolated vs page、noteAgentUse 去重、截图/PDF/导航）
 *   - IBH-03：searchHost() 适配（alive: false 判定、followRedirect、isLoading/getUrl）
 *   - IBH-04：UI 方法（listTabRows 合并会话标题与回收过期占用、openBrowserWindow 优先级、captureTabDataUrl、listSites/clearAllSiteData）
 *   - IBH-05：非原生 nativeAvailable: false 全接口安全降级与 fail-closed
 *   - IOS-BR-01：createSystemHandlers 的 browserView / browserData 接线
 *   - IOS-BR-02：normalizeIosEnabledTools 过滤 mcp:browser/-mcp:browser；IosMcpRuntime.resolveServersForOverlay 收拢 callers 为 ['tools']
 *   - IOS-BR-03：createSystemHandlers 的 browserHistory 6 个处理器透传 + compileInvokeHandlers 6 条 browser-history:* 通道 + IosBrowserHost 透传 history
 */
import { defineTool } from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'
import {
  BrowserHistoryService,
  DOM_TELEMETRY_INIT_SCRIPT,
  mcpNamespaceDescription
} from '@shuvix/agent-runtime'
import { InMemoryBrowserHistoryDao, InMemoryMcpServerDao } from '@shuvix/app-storage'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({})
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: {
    getStatus: vi.fn(() => ({ phase: 'idle' })),
    ensureClient: vi.fn(async () => ({})),
    stop: vi.fn(async () => undefined),
    mountWorkspace: vi.fn()
  }
}))

import { createSystemHandlers } from '../bridge/handlers/systemHandlers'
import type { MobileHostContext } from '../bridge/hostContext'
import {
  compileInvokeHandlers,
  normalizeIosEnabledTools,
  type TypedIosHandlers
} from '../bridge/types'
import {
  IosBrowserHost,
  type NativeBrowserTabRecord,
  type ShuviXBrowserPluginApi
} from '../iosBrowserHost'
import { IosMcpRuntime } from '../iosMcpServers'

interface FakePluginBundle {
  plugin: ShuviXBrowserPluginApi
  tabs: NativeBrowserTabRecord[]
  emitTabsChanged(payload?: { count?: number }): void
  removeListener: ReturnType<typeof vi.fn>
  configure: ReturnType<typeof vi.fn>
  listTabs: ReturnType<typeof vi.fn>
  createTab: ReturnType<typeof vi.fn>
  closeTab: ReturnType<typeof vi.fn>
  navigate: ReturnType<typeof vi.fn>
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

function makeFakePlugin(): FakePluginBundle {
  let seq = 0
  const tabs: NativeBrowserTabRecord[] = []
  let listenerFn: ((payload?: { count?: number }) => void) | null = null
  const removeListener = vi.fn(async () => {
    listenerFn = null
  })

  const configure = vi.fn(async () => ({ ok: true }))
  const listTabs = vi.fn(async () => ({ tabs: [...tabs] }))
  const createTab = vi.fn(
    async (opts: { url?: string; openerSessionId?: string; foreground?: boolean }) => {
      const tab: NativeBrowserTabRecord = {
        id: `tab-${++seq}`,
        url: opts.url ?? 'about:blank',
        title: `Title ${seq}`,
        loading: false,
        active: Boolean(opts.foreground),
        openerSessionId: opts.openerSessionId
      }
      tabs.push(tab)
      return { tab }
    }
  )
  const closeTab = vi.fn(async ({ tabId }: { tabId: string }) => {
    const idx = tabs.findIndex((t) => t.id === tabId)
    if (idx >= 0) tabs.splice(idx, 1)
    return { ok: true }
  })
  const navigate = vi.fn(async () => ({ ok: true }))
  const evaluate = vi.fn(async () => ({ json: 'null' }))
  const screenshot = vi.fn(async () => ({ data: 'BASE64PNG', mimeType: 'image/png' }))
  const printToPdf = vi.fn(async () => ({ data: 'BASE64PDF' }))
  const presentTab = vi.fn(async () => ({ ok: true }))
  const dismissBrowser = vi.fn(async () => ({ ok: true }))
  const followRedirect = vi.fn(async ({ url }: { url: string }) => ({ url: `${url}/final` }))
  const listSiteData = vi.fn(async () => ({
    sites: [
      {
        site: 'example.com',
        origins: ['https://example.com', 'https://www.example.com'],
        cookieCount: 4,
        storageBytes: 2048
      }
    ]
  }))
  const clearAllData = vi.fn(async () => ({ ok: true }))
  const addListener = vi.fn(async (eventName: string, cb: (payload: unknown) => void) => {
    if (eventName === 'browserTabsChanged') {
      listenerFn = cb as (payload?: { count?: number }) => void
    }
    return { remove: removeListener }
  })

  const plugin: ShuviXBrowserPluginApi = {
    configure,
    listTabs,
    createTab,
    closeTab,
    navigate,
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
    emitTabsChanged(payload?: { count?: number }) {
      listenerFn?.(payload)
    },
    removeListener,
    configure,
    listTabs,
    createTab,
    closeTab,
    navigate,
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

afterEach(() => {
  vi.restoreAllMocks()
})

describe('IosBrowserHost（IBH-01..IBH-05）', () => {
  it('IBH-01 initialize()/dispose() 幂等与 browserTabsChanged 带 count 转发', async () => {
    const fp = makeFakePlugin()
    const onTabsChanged = vi.fn()
    const host = new IosBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      onTabsChanged
    })

    expect(host.isSupported).toBe(true)

    await host.initialize()
    await host.initialize()
    expect(fp.configure).toHaveBeenCalledTimes(1)
    expect(fp.configure).toHaveBeenCalledWith({ telemetryScript: DOM_TELEMETRY_INIT_SCRIPT })
    expect(fp.addListener).toHaveBeenCalledTimes(1)

    // 带 count 转发，并记忆最近 count
    fp.emitTabsChanged({ count: 3 })
    fp.emitTabsChanged({})
    expect(onTabsChanged).toHaveBeenNthCalledWith(1, 3)
    expect(onTabsChanged).toHaveBeenNthCalledWith(2, 3)

    await host.dispose()
    await host.dispose()
    expect(fp.removeListener).toHaveBeenCalledTimes(1)
  })

  it('IBH-02 webViewHost() 适配：isolated vs page、noteAgentUse 去重、截图/PDF/导航与 JSON 解析', async () => {
    const fp = makeFakePlugin()
    const onTabsChanged = vi.fn()
    const host = new IosBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      onTabsChanged
    })
    await host.initialize()
    fp.emitTabsChanged({ count: 1 })
    onTabsChanged.mockClear()

    const wv = host.webViewHost()
    const tab = await wv.createTab('https://ios.example', { openerSessionId: 's1' })
    expect(tab.id).toBe('tab-1')
    expect(fp.createTab).toHaveBeenCalledWith({
      url: 'https://ios.example',
      openerSessionId: 's1',
      foreground: false
    })

    expect(await wv.listTabs()).toHaveLength(1)
    expect((await wv.getTab('tab-1'))?.url).toBe('https://ios.example')
    expect(await wv.getTab('missing')).toBeUndefined()

    // evaluate 走 isolated，evaluateInPage 走 page
    fp.evaluate.mockResolvedValueOnce({ json: JSON.stringify({ ok: true }) })
    expect(await wv.evaluate('tab-1', '1+1')).toEqual({ ok: true })
    expect(fp.evaluate).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      expression: '1+1',
      world: 'isolated'
    })

    fp.evaluate.mockResolvedValueOnce({ json: 'undefined' })
    expect(await wv.evaluateInPage!('tab-1', 'void 0')).toBeUndefined()
    expect(fp.evaluate).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      expression: 'void 0',
      world: 'page'
    })

    // noteAgentUse 去重：同 session 不重复触发，换 session 触发
    wv.noteAgentUse!('tab-1', 's1')
    wv.noteAgentUse!('tab-1', 's1')
    wv.noteAgentUse!('tab-1', 's2')
    expect(onTabsChanged).toHaveBeenCalledTimes(2)
    expect(onTabsChanged).toHaveBeenCalledWith(1)

    await wv.navigate('tab-1', 'goto', 'https://ios.example/2')
    expect(fp.navigate).toHaveBeenCalledWith({
      tabId: 'tab-1',
      nav: 'goto',
      url: 'https://ios.example/2'
    })

    const clip = { x: 1, y: 2, width: 30, height: 40 }
    await wv.screenshot('tab-1', { clip })
    expect(fp.screenshot).toHaveBeenCalledWith({ tabId: 'tab-1', clip })

    expect(await wv.printToPdf!('tab-1')).toEqual({ data: 'BASE64PDF' })

    await wv.closeTab('tab-1')
    expect(fp.closeTab).toHaveBeenCalledWith({ tabId: 'tab-1' })
  })

  it('IBH-03 searchHost() 适配：alive: false 判定、followRedirect、isLoading/getUrl/onInfo', async () => {
    const fp = makeFakePlugin()
    const onInfo = vi.fn()
    const host = new IosBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      onInfo
    })
    const sh = host.searchHost()

    const tabId = await sh.createTab('https://www.google.com/search?q=x', { openerSessionId: 's1' })
    expect(tabId).toBe('tab-1')
    fp.tabs[0]!.loading = true

    expect(await sh.isLoading(tabId)).toBe(true)
    expect(await sh.getUrl(tabId)).toBe('https://www.google.com/search?q=x')

    // 正常 evalScript
    fp.evaluate.mockResolvedValueOnce({
      json: JSON.stringify({ url: 'https://g.com', results: [] })
    })
    expect(await sh.evalScript(tabId, 'code')).toEqual({
      alive: true,
      value: { url: 'https://g.com', results: [] }
    })

    // 插件报 tab 缺失或 crashed → { alive: false }
    fp.evaluate.mockRejectedValueOnce(new Error('No browser tab "tab-1"'))
    expect(await sh.evalScript(tabId, 'code')).toEqual({ alive: false })

    fp.evaluate.mockRejectedValueOnce(new Error('WebView process crashed'))
    expect(await sh.evalScript(tabId, 'code')).toEqual({ alive: false })

    // 普通脚本错误 → { alive: true, value: undefined }
    fp.evaluate.mockRejectedValueOnce(new Error('SyntaxError'))
    expect(await sh.evalScript(tabId, 'code')).toEqual({ alive: true, value: undefined })

    // followRedirect 成功与异常回退
    expect(await sh.followRedirect!('https://www.google.com/goto?url=1')).toBe(
      'https://www.google.com/goto?url=1/final'
    )
    fp.followRedirect.mockRejectedValueOnce(new Error('timeout'))
    expect(await sh.followRedirect!('https://www.google.com/goto?url=2')).toBeUndefined()

    sh.onInfo!('checking')
    expect(onInfo).toHaveBeenCalledWith('checking')

    // closeTab 吞掉插件异常不抛
    fp.closeTab.mockRejectedValueOnce(new Error('already closed'))
    await expect(sh.closeTab(tabId)).resolves.toBeUndefined()
  })

  it('IBH-04 UI 方法：listTabRows 合并会话标题与回收过期占用、openBrowserWindow 优先级、captureTabDataUrl、listSites/clearAllSiteData', async () => {
    const fp = makeFakePlugin()
    const titles: Record<string, string> = { 's-1': 'Research Task' }
    const host = new IosBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      sessionTitleOf: (sid) => titles[sid]
    })

    // 1. openBrowserWindow：无 tab 时新建 google 并 present
    await host.openBrowserWindow()
    expect(fp.createTab).toHaveBeenCalledWith({
      url: 'https://www.google.com',
      foreground: true
    })
    expect(fp.presentTab).toHaveBeenCalledWith({ tabId: 'tab-1' })

    // 2. 存在多个 tab 时优先打开 active tab；无 active 时打开第一个
    fp.presentTab.mockClear()
    const tab2Id = await host.createUserTab('https://docs.example')
    expect(tab2Id).toBe('tab-2')
    fp.tabs[0]!.active = false
    fp.tabs[1]!.active = true
    await host.openBrowserWindow()
    expect(fp.presentTab).toHaveBeenCalledWith({ tabId: 'tab-2' })

    fp.presentTab.mockClear()
    fp.tabs[1]!.active = false
    await host.openBrowserWindow()
    expect(fp.presentTab).toHaveBeenCalledWith({ tabId: 'tab-1' })

    // 3. listTabRows 合并会话标题并回收已关 tab 的 agentUsage
    host.noteAgentUse('tab-1', 's-1')
    host.noteAgentUse('tab-stale', 's-1')
    const rows = await host.listTabRows()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      id: 'tab-1',
      agentSessionId: 's-1',
      agentSessionTitle: 'Research Task',
      zoomPercent: 100
    })

    // 若之后重新出现同 id tab-stale，因已被回收不应再带旧 agentSessionId
    fp.tabs.push({ id: 'tab-stale', url: 'https://new.example', title: 'New', loading: false })
    const rowsAfter = await host.listTabRows()
    expect(rowsAfter.find((r) => r.id === 'tab-stale')?.agentSessionId).toBeUndefined()

    // 4. captureTabDataUrl：正常、空 data、异常均返回 string
    expect(await host.captureTabDataUrl('tab-1', 640)).toBe('data:image/png;base64,BASE64PNG')
    fp.screenshot.mockResolvedValueOnce({ data: '', mimeType: 'image/png' })
    expect(await host.captureTabDataUrl('tab-1')).toBe('')
    fp.screenshot.mockRejectedValueOnce(new Error('capture failed'))
    expect(await host.captureTabDataUrl('tab-1')).toBe('')

    // 5. listSites & clearAllSiteData
    expect(await host.listSites()).toEqual([
      {
        site: 'example.com',
        cookieCount: 4,
        cookieBytes: 0,
        usageBytes: 2048,
        localStorage: false,
        originCount: 2
      }
    ])
    await host.clearAllSiteData()
    expect(fp.clearAllData).toHaveBeenCalledTimes(1)
  })

  it('IBH-05 非原生 nativeAvailable: false 全接口安全降级与 fail-closed', async () => {
    const fp = makeFakePlugin()
    const host = new IosBrowserHost({ plugin: fp.plugin, nativeAvailable: false })
    expect(host.isSupported).toBe(false)

    await host.initialize()
    expect(fp.configure).not.toHaveBeenCalled()
    expect(fp.addListener).not.toHaveBeenCalled()

    // 查询/只读接口安全降级
    expect(await host.listTabRows()).toEqual([])
    expect(await host.getTabUrl('t1')).toBe('')
    expect(await host.captureTabDataUrl('t1')).toBe('')
    expect(await host.listSites()).toEqual([])
    await expect(host.clearAllSiteData()).resolves.toBeUndefined()

    const wv = host.webViewHost()
    expect(await wv.listTabs()).toEqual([])
    expect(await wv.getTab('t1')).toBeUndefined()

    const sh = host.searchHost()
    expect(await sh.evalScript('t1', '1+1')).toEqual({ alive: false })
    expect(await sh.isLoading('t1')).toBe(false)
    expect(await sh.getUrl('t1')).toBeUndefined()
    expect(await sh.followRedirect!('https://google.com/goto?x=1')).toBeUndefined()
    expect(fp.evaluate).not.toHaveBeenCalled()

    // 变更/交互接口 fail-closed
    await expect(host.createUserTab()).rejects.toThrow(/unavailable in web preview/)
    await expect(host.closeUserTab('t1')).rejects.toThrow(/unavailable in web preview/)
    await expect(host.presentTab('t1')).rejects.toThrow(/unavailable in web preview/)
    await expect(host.openBrowserWindow()).rejects.toThrow(/unavailable in web preview/)
    await expect(host.navigateUserTab('t1', 'reload')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.createTab('https://a.com')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.closeTab('t1')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.navigate('t1', 'reload')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.evaluate('t1', '1')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.evaluateInPage!('t1', '1')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.screenshot('t1')).rejects.toThrow(/unavailable in web preview/)
    await expect(wv.printToPdf!('t1')).rejects.toThrow(/unavailable in web preview/)
    await expect(sh.createTab('https://a.com', { openerSessionId: 's1' })).rejects.toThrow(
      /unavailable in web preview/
    )
  })
})

describe('iOS 系统处理器与工具配置接线（IOS-BR-01, IOS-BR-02）', () => {
  it('IOS-BR-01 createSystemHandlers 的 browserView / browserData 接线', async () => {
    const fp = makeFakePlugin()
    const browserNative = new IosBrowserHost({ plugin: fp.plugin, nativeAvailable: true })
    const handlers = createSystemHandlers({
      browser: browserNative
    } as unknown as MobileHostContext)
    const bv = handlers.browserView!
    const bd = handlers.browserData!

    expect(bv.hostInfo!()).toEqual({ headless: false, interactive: true })
    expect(bv.isWindowOpen!()).toBe(false)

    const id = await bv.createTab!('https://shuvix.test')
    expect(id).toBe('tab-1')

    await bv.activateTab!(id)
    expect(fp.presentTab).toHaveBeenCalledWith({ tabId: 'tab-1' })

    await bv.navigate!(id, 'https://shuvix.test/2')
    expect(fp.navigate).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      nav: 'goto',
      url: 'https://shuvix.test/2'
    })

    await bv.goBack!(id)
    expect(fp.navigate).toHaveBeenLastCalledWith({ tabId: 'tab-1', nav: 'back' })

    await bv.goForward!(id)
    expect(fp.navigate).toHaveBeenLastCalledWith({ tabId: 'tab-1', nav: 'forward' })

    await bv.reload!(id)
    expect(fp.navigate).toHaveBeenLastCalledWith({ tabId: 'tab-1', nav: 'reload' })

    await bv.stop!(id)
    expect(fp.navigate).toHaveBeenLastCalledWith({ tabId: 'tab-1', nav: 'stop' })

    expect(await bv.capture!(id, 480)).toBe('data:image/png;base64,BASE64PNG')
    expect(fp.screenshot).toHaveBeenLastCalledWith({ tabId: 'tab-1', width: 480 })

    expect(await bd.listSites!()).toHaveLength(1)
    await bd.clearAll!()
    expect(fp.clearAllData).toHaveBeenCalledTimes(1)
    expect(bd.certExceptions!()).toEqual([])

    // 非原生时 hostInfo().interactive 为 false
    const browserPreview = new IosBrowserHost({ plugin: fp.plugin, nativeAvailable: false })
    const previewHandlers = createSystemHandlers({
      browser: browserPreview
    } as unknown as MobileHostContext)
    expect(previewHandlers.browserView!.hostInfo!()).toEqual({
      headless: false,
      interactive: false
    })
  })

  it('IOS-BR-02 normalizeIosEnabledTools 过滤 mcp:browser/-mcp:browser；resolveServersForOverlay 收拢 browser callers 为 ["tools"]', async () => {
    expect(
      normalizeIosEnabledTools([
        'mcp:browser',
        '-mcp:browser',
        'mcp:docs',
        '-mcp:legacy',
        'mcp:browser-custom'
      ])
    ).toEqual(['mcp:docs', '-mcp:legacy', 'mcp:browser-custom'])

    const runtime = new IosMcpRuntime(new InMemoryMcpServerDao())
    const openTabTool = defineTool({
      name: 'mcp__browser__open_tab',
      description: 'Open browser tab',
      parameters: obj({ url: str() }),
      execute: async () => ({ output: [{ type: 'text', text: 'Opened tab t1' }] })
    })

    vi.spyOn(runtime.manager, 'ensureServerByName').mockResolvedValue({ ok: true })
    vi.spyOn(runtime.manager, 'getRegistrationsByServerName').mockReturnValue([
      openTabTool as never
    ])
    vi.spyOn(runtime.manager, 'declarationsOf').mockReturnValue([
      {
        name: 'mcp__browser__open_tab',
        description: 'Open browser tab',
        inputSchema: { type: 'object' },
        trusted: true
      }
    ])

    const active = await runtime.resolveServersForOverlay(['mcp:browser'], 'sess-br', true)
    expect(active).toHaveLength(1)
    expect(active[0]!.server).toBe('browser')
    expect(active[0]!.description).toBe(mcpNamespaceDescription('browser'))
    expect(active[0]!.tools).toHaveLength(1)
    expect(active[0]!.tools[0]!.callers).toEqual(['tools'])
    // 不修改原始注册对象
    expect(openTabTool.callers).toBeUndefined()

    const inactive = await runtime.resolveServersForOverlay(['mcp:browser'], 'sess-br', false)
    expect(inactive).toHaveLength(1)
    expect(inactive[0]!.tools[0]!.callers).toBeUndefined()
  })

  it('IOS-BR-03 createSystemHandlers browserHistory 6 处理器透传、compileInvokeHandlers 6 条通道与 IosBrowserHost 透传 history', async () => {
    const listResult = { items: [], next: null }
    const suggestResult = [
      {
        url: 'https://shuvix.dev/',
        title: 'ShuviX',
        favicon: '',
        visitCount: 2,
        typedCount: 1,
        lastVisitAt: 1000,
        score: 10
      }
    ]
    const browserHistory = {
      list: vi.fn(async () => listResult),
      suggest: vi.fn(async () => suggestResult),
      removeItems: vi.fn(async () => undefined),
      removeUrl: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined)
    }
    const browserSearchSuggest = {
      suggest: vi.fn(async () => ['shuvix docs', 'shuvix github']),
      clearCache: vi.fn()
    }
    const fp = makeFakePlugin()
    const handlers = createSystemHandlers({
      browser: new IosBrowserHost({ plugin: fp.plugin, nativeAvailable: true }),
      browserHistory,
      browserSearchSuggest
    } as unknown as MobileHostContext)

    // 1. browserHistory 6 个处理器透传（含 list(undefined) 补空对象）
    const bh = handlers.browserHistory!
    expect(await bh.list!({ actor: 'user', limit: 20 })).toBe(listResult)
    expect(browserHistory.list).toHaveBeenLastCalledWith({ actor: 'user', limit: 20 })

    await bh.list!(undefined as never)
    expect(browserHistory.list).toHaveBeenLastCalledWith({})

    expect(await bh.suggest!('shuvix')).toBe(suggestResult)
    expect(browserHistory.suggest).toHaveBeenCalledWith('shuvix')

    expect(await bh.searchSuggest!('shuvix', 'bing')).toEqual(['shuvix docs', 'shuvix github'])
    expect(browserSearchSuggest.suggest).toHaveBeenCalledWith('shuvix', 'bing')

    await bh.remove!(['2026-09-20|1|'])
    expect(browserHistory.removeItems).toHaveBeenCalledWith(['2026-09-20|1|'])

    await bh.removeUrl!('https://shuvix.dev/')
    expect(browserHistory.removeUrl).toHaveBeenCalledWith('https://shuvix.dev/')

    await bh.clear!()
    expect(browserHistory.clear).toHaveBeenCalledTimes(1)

    // 2. compileInvokeHandlers 编译出全部 6 条 browser-history:* IPC 通道并可执行
    const invokeMap = compileInvokeHandlers(handlers as unknown as TypedIosHandlers, {
      knowledgeBaseOptions: vi.fn(async () => ({ options: [], selected: [], explicit: false }))
    })
    const expectedChannels = [
      'browser-history:list',
      'browser-history:suggest',
      'browser-history:search-suggest',
      'browser-history:remove',
      'browser-history:remove-url',
      'browser-history:clear'
    ]
    for (const ch of expectedChannels) {
      expect(invokeMap.has(ch), `missing channel ${ch}`).toBe(true)
    }

    await invokeMap.get('browser-history:list')!({ actor: 'agent' })
    expect(browserHistory.list).toHaveBeenLastCalledWith({ actor: 'agent' })
    await invokeMap.get('browser-history:suggest')!('abc')
    expect(browserHistory.suggest).toHaveBeenLastCalledWith('abc')
    await invokeMap.get('browser-history:search-suggest')!('abc', 'google')
    expect(browserSearchSuggest.suggest).toHaveBeenLastCalledWith('abc', 'google')
    await invokeMap.get('browser-history:remove')!(['2026-09-20|2|s1'])
    expect(browserHistory.removeItems).toHaveBeenLastCalledWith(['2026-09-20|2|s1'])
    await invokeMap.get('browser-history:remove-url')!('https://x.example/')
    expect(browserHistory.removeUrl).toHaveBeenLastCalledWith('https://x.example/')
    await invokeMap.get('browser-history:clear')!()
    expect(browserHistory.clear).toHaveBeenCalledTimes(2)

    // 3. IosBrowserHost 透传 history 选项给 MobileBrowserHost
    const fpHist = makeFakePlugin()
    const historySvc = new BrowserHistoryService({ store: new InMemoryBrowserHistoryDao() })
    const noteUserNavSpy = vi.spyOn(historySvc, 'noteUserNavigation')
    const iosHost = new IosBrowserHost({
      plugin: fpHist.plugin,
      nativeAvailable: true,
      history: historySvc
    })
    await iosHost.initialize()
    expect(fpHist.addListener.mock.calls.map((c) => c[0])).toEqual([
      'browserTabsChanged',
      'browserNavigationCommitted',
      'browserTitleChanged'
    ])
    const tabId = await iosHost.createUserTab('https://ios-history.example/')
    expect(noteUserNavSpy).toHaveBeenCalledWith(tabId, 'typed')
  })
})
