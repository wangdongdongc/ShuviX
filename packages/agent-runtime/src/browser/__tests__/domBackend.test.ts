/**
 * DomBrowserBackend 单测与 MCP 端到端联调（DB-01..DB-14）：
 *   - DB-01：MOBILE_BROWSER_CAPS 与动态 pdf 能力（printToPdf & writeFile 同时提供才为 true）
 *   - DB-02：短号映射 t1/t2、listTabs、openTab、closeTab（清短号与快照缓存）、navigate（清快照缓存）、tabUrl
 *   - DB-03：缺失 tab 报错；崩溃页拒绝 snapshot/click/evaluate，但允许 navigate(reload) 恢复与 closeTab 清理
 *   - DB-04：snapshot 增量 diff、full: true 全量、URL 变化全量、viewer 隔离、truncated 提示与畸形载荷
 *   - DB-05：click（有/无 nativeTap）、pressKey（有/无 nativePressKey）、fill/type/hover/scroll 失败转 details.error
 *   - DB-06：waitFor 轮询命中、超时报错与 AbortSignal 中止
 *   - DB-07：readPage（EXTRACT_PAGE_EXPR → Markdown）与 screenshot（视口与 --uid 裁剪，定位失败不截屏）
 *   - DB-08：evaluate（优先 evaluateInPage）、console/network（倒序、limit 夹紧、空态）、pdf（含无 Buffer base64 解码与 writeFile）
 *   - DB-09：connectBrowserMcpServer + createDomBrowserBackend + InMemoryTransport + Client 端到端协议联调
 *   - DB-10：崩溃自动恢复成功 + 150ms 轮询等待 + 清理该 tab 所有 viewer 快照缓存 + 更新 noteAgentUse
 *   - DB-11：recoverTab 冷却期返回 false 或抛错时抛明确崩溃错误且不清缓存不重试
 *   - DB-12：恢复后仍 crashed 或 tab 消失时报错且仅调一次 recoverTab 防死循环
 *   - DB-13：closeTab / navigate 不触发 recoverTab
 *   - DB-14：4000ms 等待上限防挂死
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDomBrowserBackend,
  createTabShortIdMap,
  MOBILE_BROWSER_CAPS,
  type WebViewHost,
  type WebViewTabInfo
} from '../domBackend'
import type { DomSnapshotPayload } from '../domOps'
import { connectBrowserMcpServer } from '../mcpServer'
import { EXTRACT_PAGE_EXPR, type ExtractedPage } from '../readPage'

interface FakeWebViewHostBundle {
  host: WebViewHost
  tabs: Map<string, WebViewTabInfo>
  listTabs: ReturnType<typeof vi.fn>
  getTab: ReturnType<typeof vi.fn>
  createTab: ReturnType<typeof vi.fn>
  closeTab: ReturnType<typeof vi.fn>
  navigate: ReturnType<typeof vi.fn>
  evaluate: ReturnType<typeof vi.fn>
  evaluateInPage: ReturnType<typeof vi.fn>
  screenshot: ReturnType<typeof vi.fn>
  noteAgentUse: ReturnType<typeof vi.fn>
}

function makeFakeHost(extra: Partial<WebViewHost> = {}): FakeWebViewHostBundle {
  let seq = 0
  const tabs = new Map<string, WebViewTabInfo>()

  const listTabs = vi.fn(async () => [...tabs.values()])
  const getTab = vi.fn(async (tabId: string) => tabs.get(tabId))
  const createTab = vi.fn(async (url: string) => {
    const tab: WebViewTabInfo = {
      id: `uuid-${++seq}`,
      url,
      title: `Page ${seq}`,
      loading: false
    }
    tabs.set(tab.id, tab)
    return tab
  })
  const closeTab = vi.fn(async (tabId: string) => {
    tabs.delete(tabId)
  })
  const navigate = vi.fn(async (tabId: string, nav: string, url?: string) => {
    const tab = tabs.get(tabId)
    if (!tab) return
    if (nav === 'goto' && url) tab.url = url
    if (nav === 'reload') tab.crashed = false
  })
  const evaluate = vi.fn(async (): Promise<unknown> => ({ ok: true }))
  const evaluateInPage = vi.fn(async (): Promise<unknown> => undefined)
  const screenshot = vi.fn(async () => ({ data: 'iVBORw0KGgo=', mimeType: 'image/png' }))
  const noteAgentUse = vi.fn()

  const host: WebViewHost = {
    listTabs,
    getTab,
    createTab,
    closeTab,
    navigate,
    evaluate: evaluate as WebViewHost['evaluate'],
    evaluateInPage: evaluateInPage as WebViewHost['evaluateInPage'],
    screenshot,
    noteAgentUse,
    ...extra
  }

  return {
    host,
    tabs,
    listTabs,
    getTab,
    createTab,
    closeTab,
    navigate,
    evaluate,
    evaluateInPage,
    screenshot,
    noteAgentUse
  }
}

const clientsToClose: Client[] = []

afterEach(async () => {
  for (const c of clientsToClose.splice(0)) {
    await c.close().catch(() => undefined)
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('DomBrowserBackend · 能力、生命周期与异常门（DB-01..DB-03）', () => {
  it('DB-01 MOBILE_BROWSER_CAPS 与动态 pdf 能力（printToPdf 与 writeFile 同时提供才为 true）', () => {
    expect(MOBILE_BROWSER_CAPS).toEqual({
      pdf: true,
      fullPageScreenshot: false,
      elementScreenshot: true,
      screenshotToFile: false,
      evaluate: true,
      network: true,
      console: true,
      rawCdp: false,
      upload: false
    })

    const none = createDomBrowserBackend({ host: makeFakeHost().host, sessionId: 's1' })
    expect(none.caps.pdf).toBe(false)
    expect(none.pdf).toBeUndefined()

    const onlyPrint = createDomBrowserBackend({
      host: makeFakeHost({ printToPdf: vi.fn(async () => ({ data: 'AA==' })) }).host,
      sessionId: 's1'
    })
    expect(onlyPrint.caps.pdf).toBe(false)
    expect(onlyPrint.pdf).toBeUndefined()

    const onlyWrite = createDomBrowserBackend({
      host: makeFakeHost({ writeFile: vi.fn(async () => undefined) }).host,
      sessionId: 's1'
    })
    expect(onlyWrite.caps.pdf).toBe(false)
    expect(onlyWrite.pdf).toBeUndefined()

    const both = createDomBrowserBackend({
      host: makeFakeHost({
        printToPdf: vi.fn(async () => ({ data: 'AA==' })),
        writeFile: vi.fn(async () => undefined)
      }).host,
      sessionId: 's1'
    })
    expect(both.caps.pdf).toBe(true)
    expect(typeof both.pdf).toBe('function')
  })

  it('DB-02 短号映射 t1/t2、listTabs、openTab、closeTab、navigate（清快照缓存）与 tabUrl', async () => {
    const h = makeFakeHost()
    const shortIds = createTabShortIdMap()
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 'sess-a' }, shortIds)

    // 空标签列表
    expect((await backend.listTabs()).text).toContain('No browser tabs open')

    // openTab 分配 t1 / t2 并标记使用
    const open1 = await backend.openTab({ url: 'https://a.example' })
    expect(open1.details).toEqual({ tabId: 't1', url: 'https://a.example' })
    expect(h.noteAgentUse).toHaveBeenCalledWith('uuid-1', 'sess-a')

    const open2 = await backend.openTab({ url: 'https://b.example' })
    expect(open2.details).toEqual({ tabId: 't2', url: 'https://b.example' })
    h.tabs.get('uuid-1')!.active = true
    h.tabs.get('uuid-2')!.loading = true

    const listed = await backend.listTabs()
    expect(listed.text).toContain('t1  Page 1 — https://a.example [active]')
    expect(listed.text).toContain('t2  Page 2 — https://b.example [loading]')

    // tabUrl：已知回 URL、未知回 undefined、宿主抛错原样上抛
    expect(await backend.tabUrl!({ tabId: 't1' })).toBe('https://a.example')
    expect(await backend.tabUrl!({ tabId: 't99' })).toBeUndefined()
    h.getTab.mockRejectedValueOnce(new Error('host boom'))
    await expect(backend.tabUrl!({ tabId: 't1' })).rejects.toThrow('host boom')

    // navigate 清理快照缓存：reload 后同 URL 下一次 snapshot 返回全量而非 diff
    const snapPayload: DomSnapshotPayload = {
      url: 'https://a.example',
      title: 'Page 1',
      lines: ['- uid=e1 button "OK"', '- uid=e2 link "Home" url="https://a.example"'],
      elementCount: 2,
      truncated: false
    }
    h.evaluate.mockResolvedValue(snapPayload)
    const s1 = await backend.snapshot({ tabId: 't1' })
    expect(s1.details?.diff).toBeUndefined()

    await backend.navigate({ tabId: 't1', nav: 'reload' })
    const s2 = await backend.snapshot({ tabId: 't1' })
    expect(s2.text).toContain('Snapshot s2 (2 elements)')
    expect(s2.details?.diff).toBeUndefined()

    // closeTab 清理短号与缓存
    const closed = await backend.closeTab({ tabId: 't1' })
    expect(closed.text).toBe('Closed tab t1.')
    expect(shortIds.uuidFor('t1')).toBe('t1')
    expect(await backend.tabUrl!({ tabId: 't1' })).toBeUndefined()
  })

  it('DB-03 缺失 tab 报错；崩溃页拒绝 snapshot/click/evaluate，但放行 navigate(reload) 与 closeTab', async () => {
    const h = makeFakeHost()
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })

    await expect(backend.snapshot({ tabId: 't404' })).rejects.toThrow('No browser tab "t404"')

    await backend.openTab({ url: 'https://crash.example' })
    h.tabs.get('uuid-1')!.crashed = true

    await expect(backend.snapshot({ tabId: 't1' })).rejects.toThrow('crashed')
    await expect(backend.click({ tabId: 't1', uid: 'e1' })).rejects.toThrow('crashed')
    await expect(backend.evaluate!({ tabId: 't1', expression: '1+1' })).rejects.toThrow('crashed')

    // 允许 navigate(reload) 恢复
    const reloaded = await backend.navigate({ tabId: 't1', nav: 'reload' })
    expect(reloaded.text).toContain('Navigated (reload) tab t1')
    expect(h.tabs.get('uuid-1')!.crashed).toBe(false)

    // 再次崩溃后允许直接 closeTab 清理
    h.tabs.get('uuid-1')!.crashed = true
    const closed = await backend.closeTab({ tabId: 't1' })
    expect(closed.text).toBe('Closed tab t1.')
    expect(h.closeTab).toHaveBeenCalledWith('uuid-1')
  })
})

describe('DomBrowserBackend · 快照与交互动作（DB-04..DB-08）', () => {
  it('DB-04 snapshot 增量 diff、full: true 强制全量、URL 变化全量、viewer 隔离、truncated 与畸形载荷', async () => {
    const h = makeFakeHost()
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://app.example' })

    const baseLines = [
      '- uid=e1 heading "App" level=1',
      '- uid=e2 button "Save"',
      '- uid=e3 textbox "Name" value="a"',
      '- uid=e4 link "Help" url="https://app.example/help"'
    ]
    const mutatedLines = [
      '- uid=e1 heading "App" level=1',
      '- uid=e2 button "Save"',
      '- uid=e3 textbox "Name" value="ab"',
      '- uid=e4 link "Help" url="https://app.example/help"'
    ]

    h.evaluate.mockResolvedValueOnce({
      url: 'https://app.example',
      title: 'App',
      lines: baseLines,
      elementCount: 4,
      truncated: false
    } satisfies DomSnapshotPayload)
    const s1 = await backend.snapshot({ tabId: 't1', viewer: 'agent-a' })
    expect(s1.text).toContain('Snapshot s1 (4 elements)')
    expect(s1.details?.diff).toBeUndefined()

    // 同一 viewer + 同 URL 小改动 → 增量 diff
    h.evaluate.mockResolvedValueOnce({
      url: 'https://app.example',
      title: 'App',
      lines: mutatedLines,
      elementCount: 4,
      truncated: true
    } satisfies DomSnapshotPayload)
    const s2 = await backend.snapshot({ tabId: 't1', viewer: 'agent-a' })
    expect(s2.details?.diff).toBe(true)
    expect(s2.text).toContain('diff vs s1: 1 changed, 3 unchanged, 0 removed')
    expect(s2.text).toContain('[truncated]')

    // 另一个 viewer → 首次看该页应回全量
    h.evaluate.mockResolvedValueOnce({
      url: 'https://app.example',
      title: 'App',
      lines: mutatedLines,
      elementCount: 4,
      truncated: false
    } satisfies DomSnapshotPayload)
    const sOtherViewer = await backend.snapshot({ tabId: 't1', viewer: 'agent-b' })
    expect(sOtherViewer.details?.diff).toBeUndefined()
    expect(sOtherViewer.text).toContain('Snapshot s3 (4 elements)')

    // full: true 强制全量
    h.evaluate.mockResolvedValueOnce({
      url: 'https://app.example',
      title: 'App',
      lines: mutatedLines,
      elementCount: 4,
      truncated: false
    } satisfies DomSnapshotPayload)
    const sFull = await backend.snapshot({ tabId: 't1', viewer: 'agent-a', full: true })
    expect(sFull.details?.diff).toBeUndefined()
    expect(sFull.text).toContain('Snapshot s4 (4 elements)')

    // URL 变化 → 回全量
    h.evaluate.mockResolvedValueOnce({
      url: 'https://app.example/next',
      title: 'Next',
      lines: mutatedLines,
      elementCount: 4,
      truncated: false
    } satisfies DomSnapshotPayload)
    const sNewUrl = await backend.snapshot({ tabId: 't1', viewer: 'agent-a' })
    expect(sNewUrl.details?.diff).toBeUndefined()
    expect(sNewUrl.text).toContain('URL: https://app.example/next')

    // 畸形载荷 → details.error
    h.evaluate.mockResolvedValueOnce(null)
    const sBad = await backend.snapshot({ tabId: 't1' })
    expect(sBad.details?.error).toBe(true)
    expect(sBad.text).toContain('Failed to capture snapshot')
  })

  it('DB-05 click（有/无 nativeTap）、pressKey（有/无 nativePressKey）、fill/type/hover/scroll 失败转 details.error', async () => {
    // 1. 无原生增强：click 走 dispatchJs=true，pressKey 走 evaluate
    const hJs = makeFakeHost()
    const bJs = createDomBrowserBackend({ host: hJs.host, sessionId: 's1' })
    await bJs.openTab({ url: 'https://a.example' })

    hJs.evaluate.mockResolvedValueOnce({ ok: true, x: 10, y: 20 })
    expect((await bJs.click({ tabId: 't1', uid: 'e1' })).text).toBe('Clicked e1.')
    expect(hJs.evaluate.mock.calls.at(-1)![1]).toContain('("e1", true)')

    hJs.evaluate.mockResolvedValueOnce({ ok: true })
    expect((await bJs.pressKey({ tabId: 't1', key: 'Enter' })).text).toBe('Pressed Enter.')

    // fill / type / hover / scroll 失败转 details.error
    hJs.evaluate.mockResolvedValueOnce({ ok: false, error: 'fill failed' })
    expect(await bJs.fill({ tabId: 't1', uid: 'e2', text: 'hi' })).toEqual({
      text: 'fill failed',
      details: { error: true }
    })

    hJs.evaluate.mockResolvedValueOnce({ ok: false, error: 'type failed' })
    expect(await bJs.type({ tabId: 't1', text: 'hi', uid: 'e2' })).toEqual({
      text: 'type failed',
      details: { error: true }
    })

    hJs.evaluate.mockResolvedValueOnce({ ok: false, error: 'hover failed' })
    expect(await bJs.hover({ tabId: 't1', uid: 'e2' })).toEqual({
      text: 'hover failed',
      details: { error: true }
    })

    hJs.evaluate.mockResolvedValueOnce({ ok: false, error: 'scroll failed' })
    expect(await bJs.scroll({ tabId: 't1', direction: 'down', uid: 'e2' })).toEqual({
      text: 'scroll failed',
      details: { error: true }
    })

    // 2. 带 nativeTap & nativePressKey
    const nativeTap = vi.fn(async () => undefined)
    const nativePressKey = vi.fn(async () => undefined)
    const hNative = makeFakeHost({ nativeTap, nativePressKey })
    const bNative = createDomBrowserBackend({ host: hNative.host, sessionId: 's1' })
    await bNative.openTab({ url: 'https://a.example' })

    hNative.evaluate.mockResolvedValueOnce({ ok: true, x: 55, y: 88 })
    expect((await bNative.click({ tabId: 't1', uid: 'e3' })).text).toBe('Clicked e3.')
    expect(hNative.evaluate.mock.calls.at(-1)![1]).toContain('("e3", false)')
    expect(nativeTap).toHaveBeenCalledWith('uuid-1', 55, 88)

    hNative.evaluate.mockClear()
    expect((await bNative.pressKey({ tabId: 't1', key: 'Escape' })).text).toBe('Pressed Escape.')
    expect(nativePressKey).toHaveBeenCalledWith('uuid-1', 'Escape')
    expect(hNative.evaluate).not.toHaveBeenCalled()
  })

  it('DB-06 waitFor 轮询命中、超时报错与 AbortSignal 中止', async () => {
    vi.useFakeTimers()
    const h = makeFakeHost()
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://a.example' })

    // 轮询第 3 次命中
    h.evaluate.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const pHit = backend.waitFor({ tabId: 't1', text: 'Ready', timeout: 2000 })
    await vi.advanceTimersByTimeAsync(600)
    expect(await pHit).toEqual({ text: 'Text found on tab t1: "Ready"' })

    // 超时报错
    h.evaluate.mockResolvedValue(false)
    const pTimeout = backend.waitFor({ tabId: 't1', text: 'Never', timeout: 500 })
    await vi.advanceTimersByTimeAsync(1000)
    const resTimeout = await pTimeout
    expect(resTimeout.details?.error).toBe(true)
    expect(resTimeout.text).toContain('Timed out waiting for text "Never" after 500ms.')

    // AbortSignal 中止
    const ac = new AbortController()
    const pAbort = backend.waitFor({ tabId: 't1', text: 'Wait', timeout: 5000, signal: ac.signal })
    ac.abort()
    await vi.advanceTimersByTimeAsync(300)
    expect(await pAbort).toEqual({ text: 'Aborted', details: { error: true } })
  })

  it('DB-07 readPage（EXTRACT_PAGE_EXPR → Markdown）与 screenshot（视口、--uid 裁剪与定位失败不截屏）', async () => {
    const h = makeFakeHost()
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://doc.example' })

    const extracted: ExtractedPage = {
      title: 'Guide',
      url: 'https://doc.example',
      html: '<h1>Hello</h1><p>World <strong>bold</strong></p>'
    }
    h.evaluate.mockResolvedValueOnce(extracted)
    const page = await backend.readPage({ tabId: 't1' })
    expect(h.evaluate).toHaveBeenCalledWith('uuid-1', EXTRACT_PAGE_EXPR)
    expect(page.text).toContain('Guide')
    expect(page.text).toContain('# Hello')
    expect(page.text).toContain('**bold**')
    expect(page.details?.url).toBe('https://doc.example')

    // 视口截图
    const shotViewport = await backend.screenshot({ tabId: 't1' })
    expect(h.screenshot).toHaveBeenCalledWith('uuid-1', undefined)
    expect(shotViewport.images).toEqual([{ data: 'iVBORw0KGgo=', mimeType: 'image/png' }])

    // 元素裁剪截图
    h.screenshot.mockClear()
    h.evaluate.mockResolvedValueOnce({ ok: true, x: 10, y: 20, width: 100, height: 50 })
    const shotEl = await backend.screenshot({ tabId: 't1', uid: 'e5' })
    expect(h.screenshot).toHaveBeenCalledWith('uuid-1', {
      clip: { x: 10, y: 20, width: 100, height: 50 }
    })
    expect(shotEl.images).toHaveLength(1)

    // 元素定位失败：返回 details.error 且不调用 host.screenshot
    h.screenshot.mockClear()
    h.evaluate.mockResolvedValueOnce({ ok: false, error: 'Element "e9" has zero visible size.' })
    const shotFail = await backend.screenshot({ tabId: 't1', uid: 'e9' })
    expect(shotFail).toEqual({
      text: 'Element "e9" has zero visible size.',
      details: { error: true }
    })
    expect(h.screenshot).not.toHaveBeenCalled()
  })

  it('DB-08 evaluate（优先 evaluateInPage）、console/network（倒序、limit 夹紧、空态）与 pdf（含无 Buffer base64 解码）', async () => {
    const written: Array<{ path: string; bytes: Uint8Array }> = []
    const h = makeFakeHost({
      printToPdf: vi.fn(async () => ({ data: btoa('%PDF-1.4\nhello') })),
      writeFile: vi.fn(async (path, bytes) => {
        written.push({ path, bytes })
      })
    })
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://eval.example' })

    // evaluate 优先走 evaluateInPage
    h.evaluateInPage.mockResolvedValueOnce({ answer: 42 })
    const evObj = await backend.evaluate!({ tabId: 't1', expression: '({ answer: 42 })' })
    expect(h.evaluateInPage).toHaveBeenCalledTimes(1)
    expect(h.evaluate).not.toHaveBeenCalled()
    expect(evObj.text).toBe('{\n  "answer": 42\n}')

    h.evaluateInPage.mockResolvedValueOnce('__undefined__')
    expect((await backend.evaluate!({ tabId: 't1', expression: 'void 0' })).text).toBe('undefined')

    h.evaluateInPage.mockRejectedValueOnce(new Error('ReferenceError: x is not defined'))
    expect(await backend.evaluate!({ tabId: 't1', expression: 'x' })).toEqual({
      text: 'ReferenceError: x is not defined',
      details: { error: true }
    })

    // console：空态、倒序、limit 夹紧 [1, 200]
    h.evaluateInPage.mockResolvedValueOnce([])
    expect((await backend.console!({ tabId: 't1' })).text).toBe('No console messages captured.')

    h.evaluateInPage.mockResolvedValueOnce([
      { level: 'error', text: 'second', ts: 2 },
      { level: 'log', text: 'first', ts: 1 }
    ])
    const conRes = await backend.console!({ tabId: 't1', limit: 999 })
    expect(h.evaluateInPage.mock.calls.at(-1)![1]).toContain('(200)')
    expect(conRes.text).toBe('[error] second\n[log] first')

    // network：空态、倒序、状态与错误、limit 夹紧
    h.evaluateInPage.mockResolvedValueOnce([])
    expect((await backend.network!({ tabId: 't1' })).text).toBe('No network requests captured.')

    h.evaluateInPage.mockResolvedValueOnce([
      {
        method: 'POST',
        url: 'https://api.example/fail',
        status: 0,
        error: 'timeout',
        durationMs: 12
      },
      { method: 'GET', url: 'https://api.example/ok', status: 200, durationMs: 5 }
    ])
    const netRes = await backend.network!({ tabId: 't1', limit: 0 })
    expect(h.evaluateInPage.mock.calls.at(-1)![1]).toContain('(1)')
    expect(netRes.text).toBe(
      'POST ERR(timeout) 12ms https://api.example/fail\nGET 200 5ms https://api.example/ok'
    )

    // pdf：在无 Buffer 环境下解码 base64 并写文件
    vi.stubGlobal('Buffer', undefined)
    expect(typeof Buffer).toBe('undefined')
    const pdfRes = await backend.pdf!({ tabId: 't1', outputPath: '/tmp/out.pdf', pageSize: 'A4' })
    expect(pdfRes.text).toContain('Saved PDF (14 bytes) to /tmp/out.pdf.')
    expect(written).toHaveLength(1)
    expect(written[0]!.path).toBe('/tmp/out.pdf')
    expect(new TextDecoder().decode(written[0]!.bytes)).toBe('%PDF-1.4\nhello')
  })
})

describe('DomBrowserBackend · MCP 端到端协议联调（DB-09）', () => {
  it('DB-09 connectBrowserMcpServer + createDomBrowserBackend + InMemoryTransport：tools/list 符合 MOBILE_BROWSER_CAPS、完整操作链与 navigate 安全门拒绝 file://', async () => {
    const h = makeFakeHost()
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 'sess-e2e' })

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await connectBrowserMcpServer(
      {
        backend,
        gates: {
          navigate: async (url) => {
            if (url.startsWith('file://')) {
              throw new Error('Blocked local file navigation by security policy.')
            }
          }
        }
      },
      serverTransport
    )

    const client = new Client({ name: 'dom-backend-test', version: '1.0.0' })
    await client.connect(clientTransport)
    clientsToClose.push(client)

    // 1. tools/list 符合 MOBILE_BROWSER_CAPS（无 CDP / upload / pdf 工具，screenshot 无 fullPage）
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    expect(names).toContain('open_tab')
    expect(names).toContain('snapshot')
    expect(names).toContain('click')
    expect(names).toContain('screenshot')
    expect(names).toContain('close_tab')
    expect(names).toContain('evaluate')
    expect(names).toContain('console')
    expect(names).toContain('network')
    expect(names).not.toContain('cdp')
    expect(names).not.toContain('events')
    expect(names).not.toContain('cdp_recipes')
    expect(names).not.toContain('upload_file')
    expect(names).not.toContain('pdf')

    const screenshotTool = tools.find((t) => t.name === 'screenshot')!
    expect(
      (screenshotTool.inputSchema.properties as Record<string, unknown>).fullPage
    ).toBeUndefined()

    // 2. open_tab → snapshot → click → screenshot → close_tab
    const opened = (await client.callTool({
      name: 'open_tab',
      arguments: { url: 'https://mobile.example/' }
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean }
    expect(opened.isError).not.toBe(true)
    expect(opened.content[0]!.text).toContain('Opened tab t1')

    h.evaluate.mockResolvedValueOnce({
      url: 'https://mobile.example/',
      title: 'Mobile Home',
      lines: ['- uid=e1 button "Start"'],
      elementCount: 1,
      truncated: false
    } satisfies DomSnapshotPayload)
    const snapped = (await client.callTool({
      name: 'snapshot',
      arguments: { tabId: 't1' }
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean }
    expect(snapped.isError).not.toBe(true)
    expect(snapped.content[0]!.text).toContain('uid=e1 button "Start"')

    h.evaluate.mockResolvedValueOnce({ ok: true, x: 50, y: 60 })
    const clicked = (await client.callTool({
      name: 'click',
      arguments: { tabId: 't1', uid: 'e1' }
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean }
    expect(clicked.isError).not.toBe(true)
    expect(clicked.content[0]!.text).toContain('Clicked e1.')

    const shot = (await client.callTool({
      name: 'screenshot',
      arguments: { tabId: 't1' }
    })) as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
      isError?: boolean
    }
    expect(shot.isError).not.toBe(true)
    expect(shot.content.some((c) => c.type === 'image' && c.data === 'iVBORw0KGgo=')).toBe(true)

    // 3. navigate 安全门拒绝 file://
    const denied = (await client.callTool({
      name: 'navigate',
      arguments: { tabId: 't1', nav: 'goto', url: 'file:///etc/passwd' }
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean }
    expect(denied.isError).toBe(true)
    expect(denied.content[0]!.text).toContain('Blocked local file navigation by security policy.')
    expect(h.navigate).not.toHaveBeenCalled()

    // 4. close_tab
    const closed = (await client.callTool({
      name: 'close_tab',
      arguments: { tabId: 't1' }
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean }
    expect(closed.isError).not.toBe(true)
    expect(closed.content[0]!.text).toBe('Closed tab t1.')
  })
})

describe('DomBrowserBackend · 崩溃自动恢复（DB-10..DB-14）', () => {
  const sampleSnapshot: DomSnapshotPayload = {
    url: 'https://recover.example/',
    title: 'Recoverable',
    lines: ['- uid=e1 button "Submit"', '- uid=e2 link "Home" url="https://recover.example/"'],
    elementCount: 2,
    truncated: false
  }

  it('DB-10 自动恢复成功 + 150ms 轮询等待 + 清理该 tab 所有 viewer 快照缓存 + 更新 noteAgentUse', async () => {
    vi.useFakeTimers()
    let pollsAfterRecover = 0
    const recoverTab = vi.fn(async (tabId: string) => {
      const tab = h.tabs.get(tabId)
      if (!tab) return false
      tab.crashed = false
      tab.loading = true
      pollsAfterRecover = 0
      return true
    })
    const h = makeFakeHost({ recoverTab })
    h.getTab.mockImplementation(async (tabId: string) => {
      const tab = h.tabs.get(tabId)
      if (!tab) return undefined
      if (tab.loading) {
        pollsAfterRecover++
        if (pollsAfterRecover >= 3) tab.loading = false
      }
      return { ...tab }
    })

    const backend = createDomBrowserBackend({ host: h.host, sessionId: 'sess-rec' })
    await backend.openTab({ url: 'https://recover.example/' })

    // 先为两个 viewer 建立快照缓存
    h.evaluate.mockResolvedValue(sampleSnapshot)
    await backend.snapshot({ tabId: 't1', viewer: 'viewer-a' })
    await backend.snapshot({ tabId: 't1', viewer: 'viewer-b' })
    h.noteAgentUse.mockClear()

    // 模拟崩溃后发起 snapshot（触发 recoverTab 并经 150ms 轮询等待 loading 结束）
    h.tabs.get('uuid-1')!.crashed = true
    let done = false
    const snapPromise = backend.snapshot({ tabId: 't1', viewer: 'viewer-a' }).then((r) => {
      done = true
      return r
    })

    await vi.advanceTimersByTimeAsync(149)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    const afterA = await snapPromise

    expect(recoverTab).toHaveBeenCalledTimes(1)
    expect(recoverTab).toHaveBeenCalledWith('uuid-1')
    expect(h.noteAgentUse).toHaveBeenCalledWith('uuid-1', 'sess-rec')
    // viewer-a 的快照缓存已被清理，返回全量而非 diff
    expect(afterA.details?.diff).toBeUndefined()
    expect(afterA.text).toContain('(2 elements)')

    // 同 tab 另一 viewer-b 的缓存也已被清理，同样返回全量
    const afterB = await backend.snapshot({ tabId: 't1', viewer: 'viewer-b' })
    expect(afterB.details?.diff).toBeUndefined()
    expect(afterB.text).toContain('(2 elements)')
  })

  it('DB-11 recoverTab 冷却期返回 false 或抛错时抛明确崩溃错误且不清缓存不重试', async () => {
    const recoverTab = vi.fn(async () => false)
    const h = makeFakeHost({ recoverTab })
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://recover.example/' })

    h.evaluate.mockResolvedValue(sampleSnapshot)
    await backend.snapshot({ tabId: 't1', viewer: 'v1' })

    // 1. 冷却期返回 false
    h.tabs.get('uuid-1')!.crashed = true
    await expect(backend.snapshot({ tabId: 't1', viewer: 'v1' })).rejects.toThrow(
      'Browser tab "t1" crashed. Call navigate(nav="reload") or open a new tab.'
    )
    expect(recoverTab).toHaveBeenCalledTimes(1)

    // 2. recoverTab 抛错同样转明确崩溃错误且不重试
    recoverTab.mockRejectedValueOnce(new Error('plugin crash'))
    await expect(backend.snapshot({ tabId: 't1', viewer: 'v1' })).rejects.toThrow(
      'Browser tab "t1" crashed. Call navigate(nav="reload") or open a new tab.'
    )
    expect(recoverTab).toHaveBeenCalledTimes(2)

    // 验证快照缓存未被清理：恢复正常后同一 viewer 仍命中增量 diff
    h.tabs.get('uuid-1')!.crashed = false
    const diffSnap = await backend.snapshot({ tabId: 't1', viewer: 'v1' })
    expect(diffSnap.details?.diff).toBe(true)
  })

  it('DB-12 恢复后仍 crashed 或 tab 消失时报错且仅调一次 recoverTab 防死循环', async () => {
    // 1. 恢复后仍为 crashed
    const recoverStillCrashed = vi.fn(async () => true)
    const h1 = makeFakeHost({ recoverTab: recoverStillCrashed })
    const b1 = createDomBrowserBackend({ host: h1.host, sessionId: 's1' })
    await b1.openTab({ url: 'https://crash.example/' })
    h1.tabs.get('uuid-1')!.crashed = true

    await expect(b1.snapshot({ tabId: 't1' })).rejects.toThrow(
      'Browser tab "t1" crashed and did not recover. Call navigate(nav="reload") or open a new tab.'
    )
    expect(recoverStillCrashed).toHaveBeenCalledTimes(1)

    // 2. recoverTab 期间 tab 消失
    const recoverVanished = vi.fn(async (tabId: string) => {
      h2.tabs.delete(tabId)
      return true
    })
    const h2 = makeFakeHost({ recoverTab: recoverVanished })
    const b2 = createDomBrowserBackend({ host: h2.host, sessionId: 's1' })
    await b2.openTab({ url: 'https://vanish.example/' })
    h2.tabs.get('uuid-1')!.crashed = true

    await expect(b2.snapshot({ tabId: 't1' })).rejects.toThrow(
      'Browser tab "t1" crashed and did not recover. Call navigate(nav="reload") or open a new tab.'
    )
    expect(recoverVanished).toHaveBeenCalledTimes(1)
  })

  it('DB-13 closeTab 与 navigate 不触发 recoverTab', async () => {
    const recoverTab = vi.fn(async () => true)
    const h = makeFakeHost({ recoverTab })
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://crash.example/' })

    h.tabs.get('uuid-1')!.crashed = true
    await backend.navigate({ tabId: 't1', nav: 'reload' })
    expect(recoverTab).not.toHaveBeenCalled()

    h.tabs.get('uuid-1')!.crashed = true
    await backend.closeTab({ tabId: 't1' })
    expect(recoverTab).not.toHaveBeenCalled()
  })

  it('DB-14 4000ms 等待上限防挂死：持续 loading 在满 4000ms 后退出等待并继续执行操作', async () => {
    vi.useFakeTimers()
    const recoverTab = vi.fn(async (tabId: string) => {
      const tab = h.tabs.get(tabId)
      if (tab) {
        tab.crashed = false
        tab.loading = true // 持续 loading 不结束
      }
      return true
    })
    const h = makeFakeHost({ recoverTab })
    h.evaluate.mockResolvedValue(sampleSnapshot)
    const backend = createDomBrowserBackend({ host: h.host, sessionId: 's1' })
    await backend.openTab({ url: 'https://slow.example/' })
    h.tabs.get('uuid-1')!.crashed = true

    let resolved = false
    const p = backend.snapshot({ tabId: 't1' }).then((res) => {
      resolved = true
      return res
    })

    // 3900ms 时仍在等待
    await vi.advanceTimersByTimeAsync(3900)
    expect(resolved).toBe(false)

    // 越过 4000ms 上限后退出等待并成功返回
    await vi.advanceTimersByTimeAsync(300)
    const res = await p
    expect(resolved).toBe(true)
    expect(res.text).toContain('Snapshot s1 (2 elements)')
    expect(recoverTab).toHaveBeenCalledTimes(1)
  })
})
