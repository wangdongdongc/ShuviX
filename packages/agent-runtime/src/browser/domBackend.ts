/**
 * DomBrowserBackend —— 跨端无 CDP 的统一 `BrowserBackend` 实现（iOS WKWebView / Android WebView 共用）。
 *
 * 面向极简的宿主原语接口 `WebViewHost`（多标签管理、导航、隔离世界执行 JS、截图、PDF），
 * 复用现有的 `BrowserBackend` / `BrowserCaps` / `browser/mcpServer.ts` / `readPage.ts` / `snapshotDiff.ts`，
 * 让 iOS 和 Android 无需 CDP 即可提供与桌面高度一致的 Agent 浏览器自动化体验。
 */
import { diffSnapshotBody } from '../cdp/snapshotDiff'
import type { BrowserBackend, BrowserCaps, BrowserOpOutput, NavKind, PdfPageSize } from './backend'
import {
  DOM_SNAPSHOT_SCRIPT,
  domClickScript,
  domElementRectScript,
  domFillScript,
  domHoverScript,
  domPressKeyScript,
  domReadConsoleScript,
  domReadNetworkScript,
  domScrollScript,
  domTypeScript,
  domWaitForTextScript,
  type DomActionOutcome,
  type DomSnapshotPayload
} from './domOps'
import { EXTRACT_PAGE_EXPR, formatReadPage, htmlToMarkdown, type ExtractedPage } from './readPage'

export interface WebViewTabInfo {
  id: string
  url: string
  title: string
  loading: boolean
  active?: boolean
  crashed?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
}

export interface WebViewHost {
  listTabs(): Promise<WebViewTabInfo[]>
  getTab(tabId: string): Promise<WebViewTabInfo | undefined>
  createTab(url: string, opts?: { openerSessionId?: string }): Promise<WebViewTabInfo>
  closeTab(tabId: string): Promise<void>
  navigate(tabId: string, nav: NavKind, url?: string): Promise<void>
  /** 在隔离世界（如 iOS `WKContentWorld.defaultClient`）执行脚本 */
  evaluate<T = unknown>(tabId: string, expression: string): Promise<T>
  /** 在页面主世界执行脚本（供 `evaluate`、`console`、`network` 工具用；缺省回退 `evaluate`） */
  evaluateInPage?<T = unknown>(tabId: string, expression: string): Promise<T>
  /** 截取视口或指定元素区域截图（base64） */
  screenshot(
    tabId: string,
    opts?: { clip?: { x: number; y: number; width: number; height: number } }
  ): Promise<{ data: string; mimeType: string }>
  /** 导出当前页面为 PDF（base64），可选 */
  printToPdf?(
    tabId: string,
    opts?: { pageSize?: PdfPageSize; landscape?: boolean; scale?: number }
  ): Promise<{ data: string }>
  /** 写本地文件（供 `pdf` 落盘），可选 */
  writeFile?(path: string, bytes: Uint8Array): Promise<void>
  /** 尝试恢复因系统内存回收而崩溃的标签页（返回 true 表示已发起重载；冷却期或不可恢复返回 false） */
  recoverTab?(tabId: string): Promise<boolean>
  /** 可选原生点击/按键增强（如 Android `dispatchTouchEvent` / `dispatchKeyEvent`） */
  nativeTap?(tabId: string, x: number, y: number): Promise<void>
  nativePressKey?(tabId: string, key: string): Promise<void>
  /** 标记某标签页正由该会话使用（不切前台，供 UI 展示圆点与确认提示） */
  noteAgentUse?(tabId: string, sessionId: string): void
}

export const MOBILE_BROWSER_CAPS: BrowserCaps = {
  pdf: true,
  fullPageScreenshot: false,
  elementScreenshot: true,
  screenshotToFile: false,
  evaluate: true,
  network: true,
  console: true,
  rawCdp: false,
  upload: false
}

export interface DomBrowserBackendOptions {
  host: WebViewHost
  sessionId: string
  caps?: Partial<BrowserCaps>
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'))
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function errOut(message: string): BrowserOpOutput {
  return { text: message, details: { error: true } }
}

/**
 * 跨会话共享的短号分配器（`t1`, `t2`, …），避免 36 字符 UUID 浪费 token。
 */
export interface TabShortIdMap {
  shortFor(uuid: string): string
  uuidFor(idOrShort: string): string
  forget(uuid: string): void
}

export function createTabShortIdMap(): TabShortIdMap {
  let seq = 0
  const uuidToShort = new Map<string, string>()
  const shortToUuid = new Map<string, string>()
  return {
    shortFor(uuid: string): string {
      let short = uuidToShort.get(uuid)
      if (!short) {
        short = `t${++seq}`
        uuidToShort.set(uuid, short)
        shortToUuid.set(short, uuid)
      }
      return short
    },
    uuidFor(idOrShort: string): string {
      return shortToUuid.get(idOrShort) ?? idOrShort
    },
    forget(uuid: string): void {
      const short = uuidToShort.get(uuid)
      if (short) {
        uuidToShort.delete(uuid)
        shortToUuid.delete(short)
      }
    }
  }
}

export function createDomBrowserBackend(
  options: DomBrowserBackendOptions,
  shortIds: TabShortIdMap = createTabShortIdMap()
): BrowserBackend {
  const { host, sessionId } = options
  const hasPdf = Boolean(host.printToPdf && host.writeFile)
  const caps: BrowserCaps = {
    ...MOBILE_BROWSER_CAPS,
    pdf: hasPdf,
    ...options.caps
  }

  /** 快照差异基线：按 `${uuid}:${viewer}` 独立存 */
  const snapshotCache = new Map<string, { seq: number; url: string; lines: string[] }>()
  let snapshotSeq = 0

  const evalPage = <T>(uuid: string, expr: string): Promise<T> =>
    host.evaluateInPage ? host.evaluateInPage<T>(uuid, expr) : host.evaluate<T>(uuid, expr)

  const clearTabSnapshots = (uuid: string): void => {
    for (const key of snapshotCache.keys()) {
      if (key.startsWith(`${uuid}:`)) snapshotCache.delete(key)
    }
  }

  const waitAfterRecovery = async (
    uuid: string,
    budgetMs = 4_000
  ): Promise<WebViewTabInfo | undefined> => {
    const deadline = Date.now() + budgetMs
    let current = await host.getTab(uuid)
    while (current && current.loading && !current.crashed && Date.now() < deadline) {
      await sleep(150)
      current = await host.getTab(uuid)
    }
    return current
  }

  const resolveTab = async (
    tabId: string,
    opts: { markUsed?: boolean; allowCrashed?: boolean } = {}
  ): Promise<WebViewTabInfo> => {
    const { markUsed = true, allowCrashed = false } = opts
    const uuid = shortIds.uuidFor(tabId)
    let tab = await host.getTab(uuid)
    if (!tab) {
      throw new Error(
        `No browser tab "${tabId}". Use list_tabs to see open tabs, or open_tab to open one.`
      )
    }
    if (tab.crashed && !allowCrashed) {
      let recovered = false
      if (host.recoverTab) {
        try {
          recovered = await host.recoverTab(tab.id)
        } catch {
          recovered = false
        }
      }
      if (recovered) {
        clearTabSnapshots(tab.id)
        const after = await waitAfterRecovery(tab.id)
        if (after && !after.crashed) {
          tab = after
        } else {
          throw new Error(
            `Browser tab "${tabId}" crashed and did not recover. Call navigate(nav="reload") or open a new tab.`
          )
        }
      } else {
        throw new Error(
          `Browser tab "${tabId}" crashed. Call navigate(nav="reload") or open a new tab.`
        )
      }
    }
    if (markUsed) host.noteAgentUse?.(tab.id, sessionId)
    return tab
  }

  const backend: BrowserBackend = {
    caps,

    async listTabs(): Promise<BrowserOpOutput> {
      const tabs = await host.listTabs()
      if (tabs.length === 0) {
        return { text: 'No browser tabs open. Call open_tab to open one.' }
      }
      const lines = tabs.map((t) => {
        const short = shortIds.shortFor(t.id)
        const flags: string[] = []
        if (t.active) flags.push('active')
        if (t.loading) flags.push('loading')
        if (t.crashed) flags.push('crashed')
        const tail = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
        return `${short}  ${t.title || '(untitled)'} — ${t.url || 'about:blank'}${tail}`
      })
      return { text: lines.join('\n') }
    },

    async tabUrl({ tabId }): Promise<string | undefined> {
      const uuid = shortIds.uuidFor(tabId)
      const tab = await host.getTab(uuid)
      return tab?.url
    },

    async openTab({ url }): Promise<BrowserOpOutput> {
      const tab = await host.createTab(url, { openerSessionId: sessionId })
      host.noteAgentUse?.(tab.id, sessionId)
      const short = shortIds.shortFor(tab.id)
      return {
        text: `Opened tab ${short}: ${tab.url || url}`,
        details: { tabId: short, url: tab.url || url }
      }
    },

    async closeTab({ tabId }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId, { markUsed: false, allowCrashed: true })
      await host.closeTab(tab.id)
      shortIds.forget(tab.id)
      clearTabSnapshots(tab.id)
      return { text: `Closed tab ${tabId}.` }
    },

    async navigate({ tabId, nav, url }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId, { allowCrashed: true })
      await host.navigate(tab.id, nav, url)
      clearTabSnapshots(tab.id)
      const updated = await host.getTab(tab.id)
      const currentUrl = updated?.url ?? url ?? tab.url
      return {
        text: `Navigated (${nav}) tab ${tabId} → ${currentUrl}`,
        details: { url: currentUrl }
      }
    },

    async snapshot({ tabId, full, viewer }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const payload = await host.evaluate<DomSnapshotPayload>(tab.id, DOM_SNAPSHOT_SCRIPT)
      if (!payload || !Array.isArray(payload.lines)) {
        return errOut(`Failed to capture snapshot on tab "${tabId}".`)
      }
      const seq = ++snapshotSeq
      const cacheKey = `${tab.id}:${viewer ?? 'default'}`
      const prev = snapshotCache.get(cacheKey)
      snapshotCache.set(cacheKey, { seq, url: payload.url, lines: payload.lines })

      const truncNote = payload.truncated ? ' [truncated]' : ''
      if (!full && prev && prev.url === payload.url) {
        const diff = diffSnapshotBody(prev.lines, payload.lines)
        if (diff) {
          const header =
            `Snapshot s${seq} (diff vs s${prev.seq}: ${diff.changed} changed, ${diff.unchanged} unchanged, ${diff.removed} removed; pass full=true for complete tree)\n` +
            `Page: ${payload.title || '(untitled)'}\nURL: ${payload.url}${truncNote}`
          return {
            text: `${header}\n\n${diff.body}`,
            details: { url: payload.url, elementCount: payload.elementCount, diff: true }
          }
        }
      }

      const body =
        payload.lines.length > 0 ? payload.lines.join('\n') : '(no interactive elements found)'
      const header = `Snapshot s${seq} (${payload.elementCount} elements${truncNote})\nPage: ${payload.title || '(untitled)'}\nURL: ${payload.url}`
      return {
        text: `${header}\n\n${body}`,
        details: { url: payload.url, elementCount: payload.elementCount }
      }
    },

    async readPage({ tabId }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const extracted = await host.evaluate<ExtractedPage>(tab.id, EXTRACT_PAGE_EXPR)
      if (!extracted || typeof extracted.html !== 'string') {
        return errOut(`Failed to read page content on tab "${tabId}".`)
      }
      const markdown = await htmlToMarkdown(extracted.html)
      return {
        text: formatReadPage(extracted, markdown),
        details: { url: extracted.url }
      }
    },

    async screenshot({ tabId, uid }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      let clip: { x: number; y: number; width: number; height: number } | undefined
      if (uid) {
        const rect = await host.evaluate<{
          ok: boolean
          error?: string
          x?: number
          y?: number
          width?: number
          height?: number
        }>(tab.id, domElementRectScript(uid))
        if (!rect?.ok || rect.width === undefined || rect.height === undefined) {
          return errOut(rect?.error ?? `Element "${uid}" could not be located for screenshot.`)
        }
        clip = { x: rect.x ?? 0, y: rect.y ?? 0, width: rect.width, height: rect.height }
      }
      const shot = await host.screenshot(tab.id, clip ? { clip } : undefined)
      return {
        text: uid
          ? `Captured screenshot of element ${uid} on tab ${tabId}.`
          : `Captured viewport screenshot of tab ${tabId}.`,
        images: [{ data: shot.data, mimeType: shot.mimeType }]
      }
    },

    async click({ tabId, uid }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const useNativeTap = Boolean(host.nativeTap)
      const res = await host.evaluate<DomActionOutcome>(tab.id, domClickScript(uid, !useNativeTap))
      if (!res?.ok) return errOut(res?.error ?? `Failed to click "${uid}".`)
      if (useNativeTap && res.x !== undefined && res.y !== undefined) {
        await host.nativeTap!(tab.id, res.x, res.y)
      }
      return { text: `Clicked ${uid}.` }
    },

    async fill({ tabId, uid, text }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const res = await host.evaluate<DomActionOutcome>(tab.id, domFillScript(uid, text))
      if (!res?.ok) return errOut(res?.error ?? `Failed to fill "${uid}".`)
      return { text: `Filled ${uid}.` }
    },

    async type({ tabId, text, uid, submitKey }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const res = await host.evaluate<DomActionOutcome>(tab.id, domTypeScript(text, uid, submitKey))
      if (!res?.ok) return errOut(res?.error ?? 'Failed to type text.')
      return { text: submitKey ? `Typed text and pressed ${submitKey}.` : 'Typed text.' }
    },

    async pressKey({ tabId, key }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      if (host.nativePressKey) {
        await host.nativePressKey(tab.id, key)
        return { text: `Pressed ${key}.` }
      }
      const res = await host.evaluate<DomActionOutcome>(tab.id, domPressKeyScript(key))
      if (!res?.ok) return errOut(res?.error ?? `Failed to press key "${key}".`)
      return { text: `Pressed ${key}.` }
    },

    async hover({ tabId, uid }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const res = await host.evaluate<DomActionOutcome>(tab.id, domHoverScript(uid))
      if (!res?.ok) return errOut(res?.error ?? `Failed to hover "${uid}".`)
      return { text: `Hovered ${uid}.` }
    },

    async scroll({ tabId, direction, amount, uid }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const res = await host.evaluate<DomActionOutcome & { scrollX?: number; scrollY?: number }>(
        tab.id,
        domScrollScript({ direction, amount, uid })
      )
      if (!res?.ok) return errOut(res?.error ?? 'Failed to scroll.')
      return {
        text: `Scrolled ${direction ?? 'down'} (position: ${res.scrollX ?? 0}, ${res.scrollY ?? 0}).`
      }
    },

    async waitFor({ tabId, text, timeout, signal }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const budget = Math.max(200, Math.min(30_000, timeout ?? 10_000))
      const deadline = Date.now() + budget
      const expr = domWaitForTextScript(text)
      while (Date.now() <= deadline) {
        if (signal?.aborted) return errOut('Aborted')
        const found = await host.evaluate<boolean>(tab.id, expr)
        if (found) return { text: `Text found on tab ${tabId}: ${JSON.stringify(text)}` }
        await sleep(250)
      }
      return errOut(`Timed out waiting for text ${JSON.stringify(text)} after ${budget}ms.`)
    },

    async evaluate({ tabId, expression }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const wrapped = `(async () => { const __r = await (${expression}); return __r === undefined ? '__undefined__' : __r })()`
      try {
        const value = await evalPage<unknown>(tab.id, wrapped)
        const text =
          value === '__undefined__'
            ? 'undefined'
            : typeof value === 'string'
              ? value
              : JSON.stringify(value, null, 2)
        return { text }
      } catch (err) {
        return errOut(err instanceof Error ? err.message : String(err))
      }
    },

    async console({ tabId, limit }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const n = Math.max(1, Math.min(200, limit ?? 50))
      const items = await evalPage<Array<{ level: string; text: string; ts: number }>>(
        tab.id,
        domReadConsoleScript(n)
      )
      if (!Array.isArray(items) || items.length === 0) {
        return { text: 'No console messages captured.' }
      }
      return {
        text: items.map((i) => `[${i.level}] ${i.text}`).join('\n')
      }
    },

    async network({ tabId, limit }): Promise<BrowserOpOutput> {
      const tab = await resolveTab(tabId)
      const n = Math.max(1, Math.min(200, limit ?? 50))
      const items = await evalPage<
        Array<{ method: string; url: string; status: number; durationMs?: number; error?: string }>
      >(tab.id, domReadNetworkScript(n))
      if (!Array.isArray(items) || items.length === 0) {
        return { text: 'No network requests captured.' }
      }
      return {
        text: items
          .map((i) => {
            const status = i.error ? `ERR(${i.error})` : String(i.status)
            const ms = i.durationMs !== undefined ? ` ${i.durationMs}ms` : ''
            return `${i.method} ${status}${ms} ${i.url}`
          })
          .join('\n')
      }
    },

    ...(hasPdf
      ? {
          async pdf({ tabId, outputPath, pageSize, landscape, scale }): Promise<BrowserOpOutput> {
            const tab = await resolveTab(tabId)
            const { data } = await host.printToPdf!(tab.id, { pageSize, landscape, scale })
            const bytes = base64ToBytes(data)
            await host.writeFile!(outputPath, bytes)
            return { text: `Saved PDF (${bytes.byteLength} bytes) to ${outputPath}.` }
          }
        }
      : {})
  }

  return backend
}
