import { describe, it, expect } from 'vitest'
import { convertWebResponseToMarkdown } from '../htmlToMarkdown'
import { KNOWN_BINARY_EXTENSIONS } from '../binaryDetect'

function makeResponse(body: string, contentType: string, url?: string): Response {
  const res = new Response(body, {
    status: 200,
    headers: { 'content-type': contentType }
  })
  if (url) {
    Object.defineProperty(res, 'url', { value: url })
  }
  return res
}

describe('convertWebResponseToMarkdown (HTM-01 .. HTM-07)', () => {
  it('HTM-01: converts basic HTML elements, collapses excess blank lines, and extracts title', async () => {
    const html = `<!doctype html>
<html>
  <head><title>  Demo Page  </title></head>
  <body>
    <h1>Main Title</h1>
    <h2>Sub Section</h2>
    <p>Hello <strong>bold</strong> and <em>italic</em>.</p>
    <ul><li>Item A</li><li>Item B</li></ul>
    <pre><code class="language-ts">const x = 1\n</code></pre>
    <blockquote><p>Quoted wisdom</p></blockquote>
    <p><br><br><br><br></p>
    <p>Tail paragraph</p>
  </body>
</html>`
    const result = await convertWebResponseToMarkdown(
      makeResponse(html, 'text/html; charset=utf-8')
    )
    expect(result).not.toBeNull()
    expect(result!.title).toBe('Demo Page')
    const md = result!.markdown
    expect(md).toContain('# Main Title')
    expect(md).toContain('## Sub Section')
    expect(md).toContain('**bold**')
    expect(md).toContain('*italic*')
    expect(md).toMatch(/^-\s+Item A$/m)
    expect(md).toMatch(/^-\s+Item B$/m)
    expect(md).toContain('```ts\nconst x = 1\n```')
    expect(md).toContain('> Quoted wisdom')
    expect(md).toContain('Tail paragraph')
    expect(md).not.toMatch(/\n{3,}/)

    // Without <title>, title is null
    const untitled = await convertWebResponseToMarkdown(
      makeResponse('<html><body><p>No title here</p></body></html>', 'text/html')
    )
    expect(untitled).not.toBeNull()
    expect(untitled!.title).toBeNull()
    expect(untitled!.markdown).toBe('No title here')
  })

  it('HTM-02: enables GFM plugin for tables, strikethrough, and task lists', async () => {
    const html = `<html><body>
      <table>
        <thead><tr><th>Name</th><th>Score</th></tr></thead>
        <tbody><tr><td>Alice</td><td>98</td></tr></tbody>
      </table>
      <p><del>old</del> and <s>deprecated</s></p>
      <ul>
        <li><input type="checkbox" checked> Done task</li>
        <li><input type="checkbox"> Open task</li>
      </ul>
    </body></html>`

    const result = await convertWebResponseToMarkdown(makeResponse(html, 'text/html'))
    expect(result).not.toBeNull()
    const md = result!.markdown
    expect(md).toContain('| Name | Score |')
    expect(md).toMatch(/\|\s*Alice\s*\|\s*98\s*\|/)
    expect(md).toMatch(/~+old~+/)
    expect(md).toMatch(/~+deprecated~+/)
    expect(md).toMatch(/\[x\]\s+Done task/)
    expect(md).toMatch(/\[ \]\s+Open task/)
  })

  it('HTM-03: strips script, style, noscript, and template contents completely', async () => {
    const html = `<html>
      <head>
        <style>.hidden { color: red; } /* SECRET_STYLE */</style>
        <script>window.__SECRET_SCRIPT__ = true;</script>
      </head>
      <body>
        <script>console.log("BODY_SCRIPT_LEAK")</script>
        <style>body { background: blue; }</style>
        <noscript>NOSCRIPT_FALLBACK_TEXT</noscript>
        <template><p>TEMPLATE_INERT_TEXT</p></template>
        <main><p>Visible article text</p></main>
      </body>
    </html>`

    const result = await convertWebResponseToMarkdown(makeResponse(html, 'text/html'))
    expect(result).not.toBeNull()
    const md = result!.markdown
    expect(md).toContain('Visible article text')
    expect(md).not.toContain('SECRET_STYLE')
    expect(md).not.toContain('__SECRET_SCRIPT__')
    expect(md).not.toContain('BODY_SCRIPT_LEAK')
    expect(md).not.toContain('background: blue')
    expect(md).not.toContain('NOSCRIPT_FALLBACK_TEXT')
    expect(md).not.toContain('TEMPLATE_INERT_TEXT')
  })

  it('HTM-04: resolves relative links/images against response.url and preserves special schemes', async () => {
    const html = `<html><body>
      <p><a href="./next">Next</a></p>
      <p><a href="../top">Top</a></p>
      <p><a href="/abs/path">Abs</a></p>
      <p><a href="#section-1">Anchor</a></p>
      <p><a href="mailto:test@example.com">Mail</a></p>
      <p><a href="javascript:void(0)">JsLink</a></p>
      <p><a href="http://[invalid-host">Malformed</a></p>
      <p><img src="/img/logo.png" alt="Logo"></p>
      <p><img src="data:image/png;base64,AAAA" alt="Inline"></p>
    </body></html>`

    const withUrl = await convertWebResponseToMarkdown(
      makeResponse(html, 'text/html', 'https://docs.example.com/a/b/page.html')
    )
    expect(withUrl).not.toBeNull()
    const md = withUrl!.markdown
    expect(md).toContain('[Next](https://docs.example.com/a/b/next)')
    expect(md).toContain('[Top](https://docs.example.com/a/top)')
    expect(md).toContain('[Abs](https://docs.example.com/abs/path)')
    expect(md).toContain('[Anchor](#section-1)')
    expect(md).toContain('[Mail](mailto:test@example.com)')
    expect(md).toContain('JsLink')
    expect(md).toContain('Malformed')
    expect(md).toContain('![Logo](https://docs.example.com/img/logo.png)')
    expect(md).toContain('![Inline](data:image/png;base64,AAAA)')

    // Without response.url, relative hrefs are kept as-is
    const noUrl = await convertWebResponseToMarkdown(
      makeResponse('<p><a href="./rel">Rel</a></p>', 'text/html')
    )
    expect(noUrl).not.toBeNull()
    expect(noUrl!.markdown).toContain('[Rel](./rel)')
  })

  it('HTM-05: converts RSS 2.0 XML feeds including untitled and linkless items', async () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>ShuviX News</title>
    <description>Latest updates</description>
    <item>
      <title>Release 1.0</title>
      <link>https://example.com/r1</link>
      <pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate>
      <description>First release notes.</description>
    </item>
    <item>
      <title>Linkless Note</title>
      <description>No URL attached.</description>
    </item>
    <item>
      <description>Entry without title.</description>
    </item>
  </channel>
</rss>`

    for (const mime of ['application/xml; charset=utf-8', 'application/rss+xml']) {
      const result = await convertWebResponseToMarkdown(makeResponse(rss, mime))
      expect(result).not.toBeNull()
      expect(result!.title).toBe('ShuviX News')
      const md = result!.markdown
      expect(md).toContain('# ShuviX News')
      expect(md).toContain('Latest updates')
      expect(md).toContain('## [Release 1.0](https://example.com/r1)')
      expect(md).toContain('*Mon, 01 Jan 2026 00:00:00 GMT*')
      expect(md).toContain('First release notes.')
      expect(md).toContain('## Linkless Note')
      expect(md).toContain('No URL attached.')
      expect(md).toContain('## Untitled')
      expect(md).toContain('Entry without title.')
    }
  })

  it('HTM-06: converts Atom XML feeds with namespace, subtitle, entries, links, dates, and summaries', async () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Engineering Blog</title>
  <subtitle>Deep dives into local-first systems</subtitle>
  <entry>
    <title>Zero Copy Reads</title>
    <link href="https://example.com/zero-copy" />
    <updated>2026-12-30T00:00:00Z</updated>
    <summary>How we moved read primitives to execd.</summary>
  </entry>
  <entry>
    <title>Second Entry</title>
    <published>2026-12-29T12:00:00Z</published>
    <content>Full content fallback when summary is absent.</content>
  </entry>
</feed>`

    const result = await convertWebResponseToMarkdown(
      makeResponse(atom, 'application/atom+xml; charset=utf-8')
    )
    expect(result).not.toBeNull()
    expect(result!.title).toBe('Engineering Blog')
    const md = result!.markdown
    expect(md).toContain('# Engineering Blog')
    expect(md).toContain('Deep dives into local-first systems')
    expect(md).toContain('## [Zero Copy Reads](https://example.com/zero-copy)')
    expect(md).toContain('*2026-12-30T00:00:00Z*')
    expect(md).toContain('How we moved read primitives to execd.')
    expect(md).toContain('## Second Entry')
    expect(md).toContain('*2026-12-29T12:00:00Z*')
    expect(md).toContain('Full content fallback when summary is absent.')
  })

  it('HTM-07: handles empty, script-only, malformed XML, generic XML, and XHTML edge cases', async () => {
    // Empty & whitespace-only
    expect(await convertWebResponseToMarkdown(makeResponse('', 'text/html'))).toBeNull()
    expect(await convertWebResponseToMarkdown(makeResponse('   \n\t  ', 'text/html'))).toBeNull()

    // Script-only HTML with no visible body
    expect(
      await convertWebResponseToMarkdown(
        makeResponse('<html><body><script>var a = 1;</script></body></html>', 'text/html')
      )
    ).toBeNull()

    // Generic non-RSS/Atom XML
    expect(
      await convertWebResponseToMarkdown(
        makeResponse('<catalog><item><name>Widget</name></item></catalog>', 'application/xml')
      )
    ).toBeNull()

    // application/xhtml+xml takes HTML branch rather than RSS branch
    const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>XHTML Doc</title></head>
  <body><h1>Hello XHTML</h1><p>Paragraph text.</p></body>
</html>`
    const xhtmlRes = await convertWebResponseToMarkdown(
      makeResponse(xhtml, 'application/xhtml+xml; charset=utf-8')
    )
    expect(xhtmlRes).not.toBeNull()
    expect(xhtmlRes!.title).toBe('XHTML Doc')
    expect(xhtmlRes!.markdown).toContain('# Hello XHTML')
    expect(xhtmlRes!.markdown).toContain('Paragraph text.')
  })

  it('HTM-07 (malformed XML): returns null instead of throwing SyntaxError', async () => {
    expect(
      await convertWebResponseToMarkdown(
        makeResponse('<rss><channel><title>Unclosed', 'application/xml')
      )
    ).toBeNull()
  })
})

describe('KNOWN_BINARY_EXTENSIONS (BIN-01)', () => {
  it('BIN-01: includes PDF/Office/ZIP binary formats and excludes ipynb/html/htm', () => {
    for (const ext of ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip']) {
      expect(KNOWN_BINARY_EXTENSIONS.has(ext)).toBe(true)
    }
    for (const textExt of ['.ipynb', '.html', '.htm']) {
      expect(KNOWN_BINARY_EXTENSIONS.has(textExt)).toBe(false)
    }
  })
})
