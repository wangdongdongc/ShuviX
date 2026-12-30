/**
 * 轻量纯 JS 网页/订阅源 → Markdown 转换器（零原生依赖）。
 *
 * 替代 markitdown-ts 的 URL HTML / RSS·Atom 分支：
 * - HTML 使用 turndown + @joplin/turndown-plugin-gfm + 懒加载 jsdom；
 * - RSS / Atom XML 订阅源使用 jsdom XML 解析提取标题与条目列表；
 * - 不拉入 pdf-parse / @napi-rs/canvas / mammoth / xlsx 等重型文档依赖。
 */
import type { JSDOM } from 'jsdom'

export interface HtmlConversionResult {
  title?: string | null
  markdown: string
}

interface TurndownLike {
  use(plugin: unknown): void
  remove(tags: string | string[]): void
  turndown(input: string | HTMLElement): string
}

let depsPromise: Promise<{
  JSDOM: typeof JSDOM
  createTurndown: () => TurndownLike
}> | null = null

function loadDeps(): Promise<{
  JSDOM: typeof JSDOM
  createTurndown: () => TurndownLike
}> {
  if (!depsPromise) {
    depsPromise = Promise.all([
      import('jsdom'),
      import('turndown'),
      import('@joplin/turndown-plugin-gfm')
    ])
      .then(([jsdomMod, turndownMod, gfmMod]) => {
        const TurndownCtor = (turndownMod.default ?? turndownMod) as new (
          opts?: Record<string, unknown>
        ) => TurndownLike
        const gfm =
          (gfmMod as { gfm?: unknown; default?: { gfm?: unknown } }).gfm ??
          (gfmMod as { default?: { gfm?: unknown } }).default?.gfm
        return {
          JSDOM: jsdomMod.JSDOM,
          createTurndown: () => {
            const service = new TurndownCtor({
              headingStyle: 'atx',
              codeBlockStyle: 'fenced',
              bulletListMarker: '-',
              emDelimiter: '*'
            })
            if (gfm) service.use(gfm)
            service.remove(['script', 'style', 'noscript', 'template'])
            return service
          }
        }
      })
      .catch((err) => {
        depsPromise = null
        throw err
      })
  }
  return depsPromise
}

function collapseExcessNewlines(md: string): string {
  return md.replace(/\n{3,}/g, '\n\n').trim()
}

function textOf(el: Element | null | undefined, selector: string): string {
  return el?.querySelector(selector)?.textContent?.trim() ?? ''
}

function convertFeedXml(xml: string, JSDOMClass: typeof JSDOM): HtmlConversionResult | null {
  let dom: JSDOM
  try {
    dom = new JSDOMClass(xml, { contentType: 'text/xml' })
  } catch {
    return null
  }
  const doc = dom.window.document
  if (doc.querySelector('parsererror')) return null

  const rootTag = doc.documentElement?.tagName?.toLowerCase()
  if (rootTag === 'rss') {
    const channel = doc.querySelector('channel')
    const title = textOf(channel, 'title') || null
    const desc = textOf(channel, 'description')
    const lines: string[] = []
    if (title) lines.push(`# ${title}`)
    if (desc) lines.push(desc)
    const items = [...doc.querySelectorAll('channel > item')]
    for (const item of items) {
      const itemTitle = textOf(item, 'title') || 'Untitled'
      const link = textOf(item, 'link')
      const pubDate = textOf(item, 'pubDate')
      const summary = textOf(item, 'description')
      lines.push(link ? `## [${itemTitle}](${link})` : `## ${itemTitle}`)
      if (pubDate) lines.push(`*${pubDate}*`)
      if (summary) lines.push(summary)
    }
    const markdown = collapseExcessNewlines(lines.join('\n\n'))
    return markdown ? { title, markdown } : null
  }

  if (rootTag === 'feed') {
    const feed = doc.documentElement
    const title = textOf(feed, ':scope > title') || null
    const subtitle = textOf(feed, ':scope > subtitle')
    const lines: string[] = []
    if (title) lines.push(`# ${title}`)
    if (subtitle) lines.push(subtitle)
    const entries = [...doc.querySelectorAll('feed > entry')]
    for (const entry of entries) {
      const entryTitle = textOf(entry, 'title') || 'Untitled'
      const linkEl = entry.querySelector('link[href]')
      const link = linkEl?.getAttribute('href')?.trim() || textOf(entry, 'link')
      const updated = textOf(entry, 'updated') || textOf(entry, 'published')
      const summary = textOf(entry, 'summary') || textOf(entry, 'content')
      lines.push(link ? `## [${entryTitle}](${link})` : `## ${entryTitle}`)
      if (updated) lines.push(`*${updated}*`)
      if (summary) lines.push(summary)
    }
    const markdown = collapseExcessNewlines(lines.join('\n\n'))
    return markdown ? { title, markdown } : null
  }

  return null
}

/**
 * 将 UTF-8 Response（HTML 或 RSS/Atom XML）转换为 Markdown。
 * 与 UrlConverter 签名兼容，可直接注入 `readUrlContent`。
 */
export async function convertWebResponseToMarkdown(
  response: Response
): Promise<HtmlConversionResult | null> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const text = await response.text()
  if (!text.trim()) return null

  const { JSDOM: JSDOMClass, createTurndown } = await loadDeps()

  if (contentType.includes('xml') && !contentType.includes('xhtml')) {
    return convertFeedXml(text, JSDOMClass)
  }

  const baseUrl = response.url && /^https?:\/\//i.test(response.url) ? response.url : undefined
  const dom = new JSDOMClass(text, baseUrl ? { url: baseUrl } : undefined)
  const doc = dom.window.document
  const title = doc.title?.trim() || null
  const body = doc.body
  if (!body) return null

  // Resolve relative links/images against response.url when available so Markdown links stay usable
  if (baseUrl) {
    for (const a of body.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href')
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) continue
      try {
        a.setAttribute('href', new URL(href, baseUrl).href)
      } catch {
        // leave malformed href as-is
      }
    }
    for (const img of body.querySelectorAll('img[src]')) {
      const src = img.getAttribute('src')
      if (!src || src.startsWith('data:')) continue
      try {
        img.setAttribute('src', new URL(src, baseUrl).href)
      } catch {
        // leave malformed src as-is
      }
    }
  }

  const service = createTurndown()
  const markdown = collapseExcessNewlines(service.turndown(body))
  if (!markdown) return null
  return { title, markdown }
}
