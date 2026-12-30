/**
 * read 工具的 URL 分支（urlFetch.ts）。fetch / render 是注入的桩；转换器默认是真的纯 JS
 * convertWebResponseToMarkdown（turndown + GFM + RSS/Atom XML 解析）。
 * 要看「交给转换器的那份响应长什么样」时才换成 spy。
 *
 * AbortSignal.timeout 不受假时钟驱动：超时用例 spy 它，换成手里一个 controller 的 signal。
 * 桩的响应流要在 init.signal 中止时报错，和真的 fetch 一样，否则读响应体的那一步永远等不到。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { convertWebResponseToMarkdown } from '../htmlToMarkdown'
import {
  charsetOf,
  chromeUserAgent,
  classifyBody,
  decodeBody,
  describeFailure,
  MAX_RESPONSE_BYTES,
  rasterImageMimeOf,
  readUrlContent,
  SELF_DECLARED_USER_AGENT,
  URL_FETCH_TIMEOUT_MS,
  visibleTextLength,
  type ReadUrlOptions,
  type UrlCleaner,
  type UrlConverter,
  type UrlFetch,
  type UrlImageReader,
  type UrlRenderer
} from '../urlFetch'
import { cleanMainContent } from '../mainContent'

const URL_ = 'https://example.test/page'
const CHROME_UA = 'Mozilla/5.0 (test) Chrome/142.0.0.0 Safari/537.36'
const ABORTED = 'Aborted'
const HTML = 'text/html; charset=utf-8'
const SECRET = 'SECRET-BODY-MARKER'
const HINT = 'Calling read again right now will not help'
/** 整句提示：read 用的是 ShuviX 的浏览器，要登录或人机验证就请用户去那儿过一遍 */
const HINT_FULL = `${HINT}. read loads pages with ShuviX's browser, so if the page needs a login or a human check, tell the user to open this address in ShuviX's browser and sign in or pass the check there; after that read can load it.`
const NOTE_START = 'Note: the page returned very little text.'

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

/** GBK 的「中文」；Node 的 TextEncoder 只会 UTF-8，手写字节 */
const GBK_ZHONGWEN = [0xd6, 0xd0, 0xce, 0xc4]
/** Shift_JIS 的「テスト」 */
const SJIS_TESUTO = [0x83, 0x65, 0x83, 0x58, 0x83, 0x67]

/** 响应体一律给字节：给字符串时 Response 会自己添一个 text/plain 类型 */
function respond(
  body: string | Uint8Array | null,
  contentType?: string,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  const headers = new Headers(init.headers)
  if (contentType) headers.set('content-type', contentType)
  const bytes = typeof body === 'string' ? utf8(body) : body
  return new Response(bytes as BodyInit | null, { status: init.status ?? 200, headers })
}

/** 可见文字恰好 n 个字符的页面 */
const page = (n: number, ch = 'a'): string =>
  `<!doctype html><html><head><title>T</title></head><body><p>${ch.repeat(n)}</p></body></html>`

/** 可见文字恰好 chars 个字符、总字节数恰好 bytes 的页面（多的全在 script 里，转换器不要它） */
function paddedPage(chars: number, bytes: number): string {
  const open = '<!doctype html><html><head><title>T</title><script>'
  const close = `</script></head><body><p>${'a'.repeat(chars)}</p></body></html>`
  return open + 'x'.repeat(bytes - open.length - close.length) + close
}

/** 没有可见文字的页面（一个 SPA 的空壳） */
const EMPTY_PAGE =
  '<!doctype html><html><head><title>T</title></head><body><div id="root"></div></body></html>'

const realConvert: UrlConverter = (response) => convertWebResponseToMarkdown(response)

function fetchSeq(...responses: Array<Response | Error>): ReturnType<typeof vi.fn<UrlFetch>> {
  let i = 0
  return vi.fn<UrlFetch>(async () => {
    const next = responses[Math.min(i++, responses.length - 1)]
    if (next instanceof Error) throw next
    return next
  })
}

function options(fetch: UrlFetch, overrides: Partial<ReadUrlOptions> = {}): ReadUrlOptions {
  return { fetch, convert: realConvert, userAgent: CHROME_UA, abortError: ABORTED, ...overrides }
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
  (result.content[0] as { text: string }).text

/** 一个什么都能看的转换器 spy：记下交给它的响应（类型、地址、正文） */
function spyConvert(
  markdown: string | null = '# ok',
  title: string | null = null
): {
  convert: ReturnType<typeof vi.fn<UrlConverter>>
  seen: Array<{ type: string | null; url: string; bytes: Buffer; disposition: string | null }>
} {
  const seen: Array<{
    type: string | null
    url: string
    bytes: Buffer
    disposition: string | null
  }> = []
  const convert = vi.fn<UrlConverter>(async (response) => {
    seen.push({
      type: response.headers.get('content-type'),
      url: response.url,
      disposition: response.headers.get('content-disposition'),
      bytes: Buffer.from(await response.clone().arrayBuffer())
    })
    return { title, markdown }
  })
  return { convert, seen }
}

/** 永不结束的响应流：init.signal 中止时报错；cancel 被记下 */
function stallingFetch(contentType = 'text/plain'): {
  fetch: UrlFetch
  started: Promise<void>
} {
  let markStarted: () => void = () => {}
  const started = new Promise<void>((r) => (markStarted = r))
  const fetch: UrlFetch = async (_url, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(utf8('partial'))
          markStarted()
          init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
        }
      }),
      { headers: { 'content-type': contentType } }
    )
  return { fetch, started }
}

/** 永不回应的请求：init.signal 中止时拒绝 */
function hangingFetch(): { fetch: UrlFetch; started: Promise<void> } {
  let markStarted: () => void = () => {}
  const started = new Promise<void>((r) => (markStarted = r))
  const fetch: UrlFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      markStarted()
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })
  return { fetch, started }
}

/** 换掉 AbortSignal.timeout；手里的 controller 中止 = 超时到了 */
function controlledTimeout(): AbortController {
  const controller = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  return controller
}

beforeEach(() => {
  // markitdown 转换失败时自己往控制台写
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('chromeUserAgent', () => {
  it.each([
    ['darwin', 'Macintosh; Intel Mac OS X 10_15_7'],
    ['win32', 'Windows NT 10.0; Win64; x64'],
    ['linux', 'X11; Linux x86_64']
  ] as const)('%s：只留主版本号，没有 Electron / ShuviX', (platform, os) => {
    const ua = chromeUserAgent(platform, '142.0.7444.59')
    expect(ua).toBe(
      `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36`
    )
    expect(ua).not.toMatch(/Electron|ShuviX/)
  })
})

describe('请求', () => {
  it('UF-R1 请求头（UA 是调用方给的那个）、缓存、凭据、signal', async () => {
    const fetch = fetchSeq(respond('{}', 'application/json'))
    const signal = new AbortController().signal
    await readUrlContent(URL_, options(fetch, { acceptLanguage: 'zh-CN,en;q=0.8', signal }))

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe(URL_)
    expect(init.cache).toBe('no-store')
    expect(init.credentials).toBe('include')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const headers = init.headers as Record<string, string>
    expect(headers['User-Agent']).toBe(CHROME_UA)
    expect(headers['Accept']).toBe(
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    )
    expect(headers['Accept-Language']).toBe('zh-CN,en;q=0.8')
  })

  it('UF-R2 没给语言就不带 Accept-Language', async () => {
    const fetch = fetchSeq(respond('{}', 'application/json'))
    await readUrlContent(URL_, options(fetch))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Accept-Language')
  })

  it('UF-R3 403 时用自报身份的 UA 重试一次，成功就用它', async () => {
    const render = vi.fn<UrlRenderer>(async () => null)
    const fetch = fetchSeq(respond('no', HTML, { status: 403 }), respond(page(500), HTML))
    const result = await readUrlContent(URL_, options(fetch, { render }))

    expect(fetch).toHaveBeenCalledTimes(2)
    const uaOf = (i: number): string =>
      (fetch.mock.calls[i][1].headers as Record<string, string>)['User-Agent']
    expect(uaOf(0)).toBe(CHROME_UA)
    expect(uaOf(1)).toBe(SELF_DECLARED_USER_AGENT)
    expect(textOf(result)).toContain('a'.repeat(500))
    // 重试拿到的是网页：照样再渲染一遍（渲染没拿到 → 用请求到的那份）
    expect(render).toHaveBeenCalledTimes(1)
  })

  it('UF-R4 重试过的 403 不再重试第三次；第一次响应的流被取消', async () => {
    const cancel = vi.fn()
    const first = new Response(
      new ReadableStream<Uint8Array>({
        pull: (c) => c.enqueue(utf8('x')),
        cancel
      }),
      { status: 403 }
    )
    const fetch = fetchSeq(first, respond('no', HTML, { status: 403 }))
    await expect(readUrlContent(URL_, options(fetch))).rejects.toThrow('HTTP 403')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it.each([401, 404, 429, 451, 500, 503])('UF-R5 %d 不重试', async (status) => {
    const fetch = fetchSeq(respond('no', HTML, { status }))
    await expect(readUrlContent(URL_, options(fetch))).rejects.toThrow(`HTTP ${status}`)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('UF-R6 重试之后是别的状态：按那个状态报，不说成 403', async () => {
    const fetch = fetchSeq(
      respond('no', HTML, { status: 403 }),
      respond('no', HTML, { status: 404 })
    )
    const render = vi.fn<UrlRenderer>(async () => null)
    await expect(readUrlContent(URL_, options(fetch, { render }))).rejects.toThrow(
      new Error(`HTTP 404 from ${URL_}.`)
    )
    expect(render).not.toHaveBeenCalled()
  })
})

describe('编码', () => {
  it.each([
    ['UTF-8 BOM 胜过响应头', [0xef, 0xbb, 0xbf, 0x41], 'text/html; charset=gbk', 'utf-8'],
    ['UTF-16LE BOM', [0xff, 0xfe, 0x41, 0], 'text/plain; charset=gbk', 'utf-16le'],
    ['UTF-16BE BOM', [0xfe, 0xff, 0, 0x41], '', 'utf-16be']
  ])('UF-C1 %s', (_name, bytes, contentType, expected) => {
    expect(charsetOf(Uint8Array.from(bytes), contentType)).toBe(expected)
  })

  it('UF-C2 响应头胜过 meta，带引号也认', () => {
    const body = utf8('<meta charset="big5">')
    expect(charsetOf(body, 'text/html; charset=gbk')).toBe('gbk')
    expect(charsetOf(body, 'text/html; charset="gbk"')).toBe('gbk')
  })

  it.each([
    ['<meta charset>', '<html><meta charset="gbk">', 'text/html', 'gbk'],
    ['不带引号', '<meta charset=gbk>', 'text/html', 'gbk'],
    [
      'http-equiv 写法',
      '<meta http-equiv="Content-Type" content="text/html; charset=gbk">',
      'text/html',
      'gbk'
    ],
    ['XML 声明', `<?xml version="1.0" encoding="gbk"?><a/>`, 'application/xml', 'gbk'],
    ['+xml 的 XML 声明', `<?xml version='1.0' encoding='gbk'?><a/>`, 'application/rss+xml', 'gbk'],
    ['没有类型时也看文档', '<meta charset="gbk">', '', 'gbk'],
    ['octet-stream 也看文档', '<meta charset="gbk">', 'application/octet-stream', 'gbk']
  ])('UF-C3 文档内声明：%s', (_name, body, contentType, expected) => {
    expect(charsetOf(utf8(body), contentType)).toBe(expected)
  })

  it.each([
    ['JSON 正文里的 charset= 字样', '{"html":"<meta charset=gbk>"}', 'application/json'],
    ['纯文本里的', '<meta charset=gbk>', 'text/plain'],
    ['都没有', '<p>x</p>', 'text/html'],
    ['都没有也没类型', 'x', '']
  ])('UF-C4 回到 UTF-8：%s', (_name, body, contentType) => {
    expect(charsetOf(utf8(body), contentType)).toBe('utf-8')
  })

  it('UF-C5 4096 字节之后的 meta 不算', () => {
    const body = utf8(`<html><!-- ${'x'.repeat(5000)} --><meta charset="gbk">`)
    expect(charsetOf(body, 'text/html')).toBe('utf-8')
  })

  it('UF-C6 不认识的编码名按 UTF-8 解', () => {
    expect(decodeBody(utf8('中文'), 'text/plain; charset=x-no-such-charset')).toBe('中文')
  })

  it('UF-C7 GBK 页面（响应头声明）经真转换器不乱码', async () => {
    const body = Buffer.concat([
      Buffer.from('<html><body><p>'),
      Buffer.from(GBK_ZHONGWEN),
      Buffer.from('</p></body></html>')
    ])
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(body, 'text/html; charset=gbk')))
    )
    expect(textOf(result)).toContain('中文')
    expect(textOf(result)).not.toContain('�')
  })

  it('UF-C8 Shift_JIS 页面（只有 meta 声明）不乱码，交给转换器的已是 UTF-8', async () => {
    const body = Buffer.concat([
      Buffer.from('<html><head><meta charset="shift_jis"></head><body><p>'),
      Buffer.from(SJIS_TESUTO),
      Buffer.from('</p></body></html>')
    ])
    const { convert, seen } = spyConvert()
    await readUrlContent(URL_, options(fetchSeq(respond(body, 'text/html')), { convert }))
    expect(seen[0].type).toBe('text/html; charset=utf-8')
    expect(seen[0].bytes.toString('utf-8')).toContain('テスト')

    const real = await readUrlContent(URL_, options(fetchSeq(respond(body, 'text/html'))))
    expect(textOf(real)).toContain('テスト')
  })

  it('UF-C9 原样返回的文本也按声明的编码解', async () => {
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(Uint8Array.from(GBK_ZHONGWEN), 'text/plain; charset=gbk')))
    )
    expect(textOf(result)).toBe(`URL: ${URL_} (text/plain)\n\n中文`)
  })

  it('UF-C10 UTF-16 的 JSON（BOM）解对，BOM 不留在结果里', async () => {
    const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"a":1}', 'utf16le')])
    const result = await readUrlContent(URL_, options(fetchSeq(respond(body, 'application/json'))))
    expect(textOf(result)).toBe(`URL: ${URL_} (application/json)\n\n{"a":1}`)
  })
})

describe('classifyBody', () => {
  it.each([
    ['text/html', 'html'],
    ['TEXT/HTML; charset=utf-8', 'html'],
    ['application/xhtml+xml', 'html'],
    ['text/plain', 'text'],
    ['text/css', 'text'],
    ['text/csv', 'text'],
    ['application/json', 'text'],
    ['application/problem+json', 'text'],
    ['application/rss+xml', 'text'],
    ['image/svg+xml', 'text'],
    ['application/xml', 'text'],
    ['application/javascript', 'text'],
    ['application/yaml', 'text'],
    ['application/x-ndjson', 'text'],
    ['application/pdf', 'binary'],
    ['image/png', 'binary'],
    ['application/zip', 'binary']
  ])('UF-K1 %s → %s（只看类型，不看内容）', (contentType, kind) => {
    expect(classifyBody(contentType, utf8('whatever'))).toBe(kind)
  })

  describe.each([[''], ['application/octet-stream'], ['binary/octet-stream']])(
    '类型 %j 时看内容',
    (contentType) => {
      it('UF-K2 HTML 嗅探：doctype / <html> / 前面有注释和空白，大小写不论', () => {
        for (const body of [
          '<!doctype html><p>',
          '<!DOCTYPE HTML>',
          '  \n<html lang="en">',
          '<HTML>',
          '<!-- a --><!-- b -->\n<html>',
          '<!-- a\nb -->  <!doctype html>'
        ]) {
          expect(classifyBody(contentType, utf8(body)), body).toBe('html')
        }
      })

      it('UF-K3 片段和看着像的不算 HTML', () => {
        for (const body of ['<div>x</div>', '<htmlish>', 'text <html>', '{"a":1}', '']) {
          expect(classifyBody(contentType, utf8(body)), body).toBe('text')
        }
      })

      it('UF-K4 NUL 且没有 BOM → 二进制', () => {
        expect(classifyBody(contentType, Uint8Array.from([0x41, 0, 0x42]))).toBe('binary')
      })

      it('UF-K5 带 BOM 时 NUL 不算（UTF-16 文本）', () => {
        const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello', 'utf16le')])
        expect(classifyBody(contentType, body)).toBe('text')
      })

      it('UF-K6 不合法的 UTF-8 → 二进制', () => {
        expect(classifyBody(contentType, Uint8Array.from([0x41, 0xff, 0xfe, 0x42]))).toBe('binary')
      })

      it('UF-K7 合法的多字节文本 → 文本', () => {
        expect(classifyBody(contentType, utf8('中文 テスト'))).toBe('text')
      })

      it('UF-K8 文档内声明的编码也算数：GBK 字节不是二进制', () => {
        const body = Buffer.concat([
          Buffer.from('<html><meta charset="gbk">'),
          Buffer.from(GBK_ZHONGWEN)
        ])
        expect(classifyBody(contentType, body)).toBe('html')
      })

      it('UF-K9 样本截断在一个多字节字符中间：不算非法', () => {
        const body = Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from('中'), Buffer.from('b')])
        expect(classifyBody(contentType, body)).toBe('text')
      })

      it('UF-K10 没有截断：结尾半个字符就是非法', () => {
        const body = Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from('中').subarray(0, 1)])
        expect(body.length).toBe(8192)
        expect(classifyBody(contentType, body)).toBe('binary')
      })

      it('UF-K11 样本之内的非法字节，后面再多也是二进制', () => {
        const body = Buffer.concat([Buffer.from([0xff]), Buffer.alloc(20_000, 0x61)])
        expect(classifyBody(contentType, body)).toBe('binary')
      })

      it('UF-K12 样本之外的 NUL 不看', () => {
        const body = Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0])])
        expect(classifyBody(contentType, body)).toBe('text')
      })
    }
  )

  it('UF-K13 响应头声明的编码也算数（octet-stream; charset=gbk）', () => {
    expect(
      classifyBody('application/octet-stream; charset=gbk', Uint8Array.from(GBK_ZHONGWEN))
    ).toBe('text')
  })

  it('UF-K14 声明的编码不认识：按 UTF-8 严格判', () => {
    expect(classifyBody('application/octet-stream; charset=nope', utf8('中文'))).toBe('text')
    expect(classifyBody('application/octet-stream; charset=nope', Uint8Array.from([0xff]))).toBe(
      'binary'
    )
  })
})

describe('HTML 与转换器', () => {
  it('UF-H1 结果头、标题、details', async () => {
    const result = await readUrlContent(
      URL_,
      options(
        fetchSeq(
          respond('<html><head><title>Hello</title></head><body><h1>Hi</h1></body></html>', HTML)
        )
      )
    )
    expect(textOf(result)).toBe(`URL: ${URL_} — Hello — converted to Markdown\n\n# Hi`)
    expect(result.details).toEqual({
      type: 'read',
      format: 'URL',
      converted: true,
      truncated: false,
      url: URL_
    })
  })

  it('UF-H2 没有标题就不写标题那一段', async () => {
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond('<html><body><h1>Hi</h1></body></html>', HTML)))
    )
    expect(textOf(result)).toBe(`URL: ${URL_} — converted to Markdown\n\n# Hi`)
  })

  it('UF-H3 交给转换器：类型是 UTF-8 的 HTML，地址是请求的地址，content-disposition 带上', async () => {
    const { convert, seen } = spyConvert()
    const url = 'https://example.test/data.json'
    await readUrlContent(
      url,
      options(
        fetchSeq(
          respond('<html><p>x</p></html>', 'text/html', {
            headers: { 'content-disposition': 'inline; filename="a.html"' }
          })
        ),
        { convert }
      )
    )
    expect(convert).toHaveBeenCalledTimes(1)
    expect(seen[0].type).toBe('text/html; charset=utf-8')
    expect(seen[0].url).toBe(url)
    expect(seen[0].disposition).toBe('inline; filename="a.html"')
    expect(seen[0].bytes.toString('utf-8')).toBe('<html><p>x</p></html>')
  })

  it('UF-H4 没有类型但嗅探出 HTML：也走转换器', async () => {
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond('<!-- c -->\n<html><body><h1>Hi</h1></body></html>')))
    )
    expect(textOf(result)).toContain('converted to Markdown')
    expect(textOf(result)).toContain('# Hi')
  })

  it('UF-H5 普通 HTML 也渲染一遍：恰好一次、带地址和 signal；渲染没拿到就用请求到的，不带 note', async () => {
    const render = vi.fn<UrlRenderer>(async () => null)
    const signal = new AbortController().signal
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(page(500), HTML)), { render, signal })
    )
    expect(render).toHaveBeenCalledTimes(1)
    expect(render.mock.calls[0]).toEqual([URL_, signal])
    expect(textOf(result)).toBe(`URL: ${URL_} — T — converted to Markdown\n\n${'a'.repeat(500)}`)
  })
})

describe('其余文本原样返回', () => {
  const BODY = '  first\n\n\n<b>keep</b>   \t\n# not a heading\n\n'

  it.each([
    'application/json',
    'application/problem+json',
    'application/xml',
    'text/xml',
    'text/plain',
    'text/css',
    'text/csv',
    'text/yaml',
    'application/yaml',
    'application/javascript',
    'image/svg+xml'
  ])('UF-T1 %s：一个字节不改，converted=false，转换器碰都不碰', async (type) => {
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(BODY, `${type}; charset=utf-8`)), { convert, render })
    )
    expect(textOf(result)).toBe(`URL: ${URL_} (${type})\n\n${BODY}`)
    expect(result.details).toEqual({
      type: 'read',
      format: 'URL',
      converted: false,
      truncated: false,
      url: URL_
    })
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it.each(['a.html', 'a.pdf', 'a.docx', 'a.xlsx', 'a.csv', 'feed.xml', 'a.zip'])(
    'UF-T2 地址的扩展名不算数（%s）',
    async (name) => {
      const { convert } = spyConvert()
      const url = `https://example.test/${name}`
      const result = await readUrlContent(
        url,
        options(fetchSeq(respond('{"a":1}', 'application/json')), { convert })
      )
      expect(textOf(result)).toBe(`URL: ${url} (application/json)\n\n{"a":1}`)
      expect(convert).not.toHaveBeenCalled()
    }
  )

  it('UF-T3 真转换器下 JSON 也不会被它吃掉', async () => {
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(`{"secret":"${SECRET}"}`, 'application/json')))
    )
    expect(textOf(result)).toBe(`URL: ${URL_} (application/json)\n\n{"secret":"${SECRET}"}`)
  })

  it('UF-T4 没有类型：头里不写类型', async () => {
    const result = await readUrlContent(URL_, options(fetchSeq(respond('<div>frag</div>'))))
    expect(textOf(result)).toBe(`URL: ${URL_}\n\n<div>frag</div>`)
    expect(result.details).toMatchObject({ converted: false })
  })

  it('UF-T5 octet-stream 的文本：头里写 octet-stream', async () => {
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond('plain', 'application/octet-stream')))
    )
    expect(textOf(result)).toBe(`URL: ${URL_} (application/octet-stream)\n\nplain`)
  })

  it.each([
    ['空', ''],
    ['全是空白', ' \n\t ']
  ])('UF-T6 响应是%s的文本 → 一句话的错误，不渲染', async (_name, body) => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(body, 'text/plain')), { render }))
    ).rejects.toThrow(new Error(`the response from ${URL_} is empty`))
    expect(render).not.toHaveBeenCalled()
  })

  it('UF-T7 204 没有响应体：同样是 empty', async () => {
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(null, undefined, { status: 204 }))))
    ).rejects.toThrow(new Error(`the response from ${URL_} is empty`))
  })
})

describe('feed 与 notebook', () => {
  const RSS =
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><item><title>A</title><description>D</description></item></channel></rss>'
  const ATOM =
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title><entry><title>E1</title><summary>S</summary></entry></feed>'
  const NOTEBOOK = JSON.stringify({
    cells: [
      { cell_type: 'markdown', source: ['# Note'] },
      { cell_type: 'code', source: ['print(1)'], outputs: [] }
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5
  })

  it.each([
    ['RSS', RSS, 'application/rss+xml', '# Feed'],
    ['RSS（text/xml）', RSS, 'text/xml', '# Feed'],
    ['Atom', ATOM, 'application/atom+xml', '# F'],
    ['前面有注释和声明', `<?xml version="1.0"?>\n<!-- c -->\n${ATOM}`, 'application/xml', '# F']
  ])('UF-F1 %s 经真转换器成 Markdown', async (_name, body, type, heading) => {
    const result = await readUrlContent(URL_, options(fetchSeq(respond(body, type))))
    expect(textOf(result)).toContain('converted to Markdown')
    expect(textOf(result)).toContain(heading)
    expect(result.details).toMatchObject({ converted: true })
  })

  it('UF-F2 feed 交给转换器：application/xml，不带地址（扩展名不能盖过类型）', async () => {
    const { convert, seen } = spyConvert()
    await readUrlContent(
      'https://example.test/feed.html',
      options(fetchSeq(respond(RSS, 'application/rss+xml')), { convert })
    )
    expect(seen[0].type).toBe('application/xml; charset=utf-8')
    expect(seen[0].url).toBe('')
  })

  it('UF-F3 GBK 的 feed：声明的编码解开，交给转换器的是 UTF-8', async () => {
    const body = Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="gbk"?><rss version="2.0"><channel><title>'),
      Buffer.from(GBK_ZHONGWEN),
      Buffer.from('</title></channel></rss>')
    ])
    const { convert, seen } = spyConvert()
    await readUrlContent(URL_, options(fetchSeq(respond(body, 'application/xml')), { convert }))
    expect(seen[0].bytes.toString('utf-8')).toContain('中文')
  })

  it.each([
    ['别的 XML', '<?xml version="1.0"?><catalog><rss/></catalog>'],
    ['名字只是开头相同', '<rssfoo/>'],
    ['feedback', '<feedback/>'],
    ['正文里才有', 'see <rss> here']
  ])('UF-F4 %s 不是 feed：原样', async (_name, body) => {
    const { convert } = spyConvert()
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(body, 'application/xml')), { convert })
    )
    expect(textOf(result)).toBe(`URL: ${URL_} (application/xml)\n\n${body}`)
    expect(convert).not.toHaveBeenCalled()
  })

  it('UF-F5 feed 转不出来：退回原样返回', async () => {
    const convert = vi.fn<UrlConverter>(async () => {
      throw new Error('boom')
    })
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(RSS, 'application/rss+xml')), { convert })
    )
    expect(textOf(result)).toBe(`URL: ${URL_} (application/rss+xml)\n\n${RSS}`)
    expect(result.details).toMatchObject({ converted: false })
  })

  it.each(['https://example.test/a.ipynb', 'https://example.test/A.IPYNB?raw=1'])(
    'UF-N1 %s 作为纯文本原样返回，不调转换器也不渲染',
    async (url) => {
      const { convert } = spyConvert()
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
      const result = await readUrlContent(
        url,
        options(fetchSeq(respond(NOTEBOOK, 'text/plain')), { convert, render })
      )
      expect(textOf(result)).toBe(`URL: ${url} (text/plain)\n\n${NOTEBOOK}`)
      expect(result.details).toMatchObject({ converted: false })
      expect(convert).not.toHaveBeenCalled()
      expect(render).not.toHaveBeenCalled()
    }
  )

  it('UF-N2 application/json 类型的 .ipynb 同样原样返回，不送转换器', async () => {
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const url = 'https://example.test/a.ipynb'
    const result = await readUrlContent(
      url,
      options(fetchSeq(respond(NOTEBOOK, 'application/json')), { convert, render })
    )
    expect(textOf(result)).toBe(`URL: ${url} (application/json)\n\n${NOTEBOOK}`)
    expect(result.details).toMatchObject({ converted: false })
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it('UF-N3 .ipynb 只在查询串里：同样原样返回', async () => {
    const { convert } = spyConvert()
    const url = 'https://example.test/get?file=a.ipynb'
    const result = await readUrlContent(
      url,
      options(fetchSeq(respond('{"a":1}', 'application/json')), { convert })
    )
    expect(textOf(result)).toBe(`URL: ${url} (application/json)\n\n{"a":1}`)
    expect(result.details).toMatchObject({ converted: false })
    expect(convert).not.toHaveBeenCalled()
  })

  it('UF-N4 .ipynb 里不是 JSON 文本：依然原样返回且不调转换器', async () => {
    const { convert } = spyConvert()
    const url = 'https://example.test/a.ipynb'
    const body = `not json ${SECRET}`
    const result = await readUrlContent(
      url,
      options(fetchSeq(respond(body, 'text/plain')), { convert })
    )
    expect(textOf(result)).toBe(`URL: ${url} (text/plain)\n\n${body}`)
    expect(result.details).toMatchObject({ converted: false })
    expect(convert).not.toHaveBeenCalled()
  })
})

describe('二进制', () => {
  const DOWNLOAD_HINT =
    'Download it in the execution environment (e.g. via curl in bash) and inspect it with CLI tools.'
  const failed = (type: string, url = URL_): Error =>
    new Error(`could not convert ${type} from ${url}. ${DOWNLOAD_HINT}`)
  const pdf = utf8(`%PDF-1.4 ${SECRET}`)
  const zip = utf8(`PK\x03\x04 ${SECRET}`)
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.from(SECRET)])

  it('UF-B1 %PDF 不再走转换器或渲染，直接报错并引导在执行面用 bash/curl 与 CLI 工具处理', async () => {
    const { convert } = spyConvert('# Pdf text')
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const body = Buffer.concat([Buffer.from('%PDF-1.7\0'), Buffer.from([0xff, 0xfe])])
    await expect(
      readUrlContent(
        URL_,
        options(fetchSeq(respond(body, 'application/octet-stream')), { convert, render })
      )
    ).rejects.toThrow(failed('application/octet-stream'))
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it.each([
    ['PK (DOCX)', zip, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['OLE (DOC)', ole, 'application/msword'],
    ['ZIP', zip, 'application/zip']
  ])('UF-B2 %s 文件头：直接报错引导执行面下载，不调转换器也不渲染', async (_name, body, type) => {
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(body, type)), { convert, render }))
    ).rejects.toThrow(failed(type))
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it('UF-B3 PK 文件头且类型缺失：按 unknown type 直接拒绝，不调转换器', async () => {
    const { convert } = spyConvert()
    const body = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from([0, 0, 0])])
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(body)), { convert }))
    ).rejects.toThrow(failed('unknown type'))
    expect(convert).not.toHaveBeenCalled()
  })

  it.each([
    ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), 'image/png'],
    ['MP3', Buffer.from('ID3 audio'), 'audio/mpeg'],
    ['声明成 PDF 却没有文件头', Buffer.from(`not a pdf ${SECRET}`), 'application/pdf'],
    ['只有 3 个字节', Buffer.from('%PD'), 'application/pdf']
  ])('UF-B4 %s：转换器碰都不碰，一句话的错误', async (_name, body, type) => {
    const { convert } = spyConvert()
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(body, type)), { convert }))
    ).rejects.toThrow(failed(type))
    expect(convert).not.toHaveBeenCalled()
  })

  it('UF-B5 类型带参数：错误里只写类型本身', async () => {
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(Buffer.from([1, 2]), 'image/png; q=1'))))
    ).rejects.toThrow(failed('image/png'))
  })

  it('UF-B6 没有类型：unknown type', async () => {
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(Buffer.from([0x41, 0, 0x42])))))
    ).rejects.toThrow(failed('unknown type'))
  })

  it('UF-B7 octet-stream 的二进制：写 octet-stream', async () => {
    await expect(
      readUrlContent(
        URL_,
        options(fetchSeq(respond(Buffer.from([0, 1]), 'application/octet-stream')))
      )
    ).rejects.toThrow(failed('application/octet-stream'))
  })

  it.each([
    ['PDF', pdf, 'application/pdf'],
    ['ZIP', zip, 'application/zip'],
    ['OLE', ole, 'application/msword']
  ])('UF-B8 %s 错误包含执行面下载与 CLI 引导文案，且不调转换器', async (_name, body, type) => {
    const { convert } = spyConvert('# should not run')
    const error = await readUrlContent(
      URL_,
      options(fetchSeq(respond(body, type)), { convert })
    ).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    const msg = (error as Error).message
    expect(msg).toBe(`could not convert ${type} from ${URL_}. ${DOWNLOAD_HINT}`)
    expect(msg).toContain('Download it in the execution environment')
    expect(msg).toContain('curl')
    expect(msg).toContain('bash')
    expect(msg).toContain('CLI tools')
    expect(convert).not.toHaveBeenCalled()
  })

  it.each([
    ['假 PDF', pdf, 'application/pdf'],
    ['假 zip', zip, 'application/zip'],
    ['假 OLE', ole, 'application/msword']
  ])('UF-B9 %s：响应体绝不出现在错误里', async (_name, body, type) => {
    const error = await readUrlContent(URL_, options(fetchSeq(respond(body, type)))).catch(
      (e: Error) => e
    )
    expect((error as Error).message).toBe(
      `could not convert ${type} from ${URL_}. ${DOWNLOAD_HINT}`
    )
    expect((error as Error).message).not.toContain(SECRET)
    // cause 也不带
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET)
  })

  it('UF-B10 二进制不渲染', async () => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(pdf, 'application/pdf')), { render }))
    ).rejects.toThrow(failed('application/pdf'))
    expect(render).not.toHaveBeenCalled()
  })

  it('UF-B11 feed 转换成功时不留结果头以外的东西', async () => {
    const { convert } = spyConvert('Body', 'Feed')
    const rss =
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title></channel></rss>'
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(rss, 'application/rss+xml')), { convert })
    )
    expect(textOf(result)).toBe(`URL: ${URL_} — Feed — converted to Markdown\n\nBody`)
  })
})

describe('大小限制', () => {
  const TOO_LARGE = new Error('response is larger than the 5 MB limit')

  function chunked(
    chunks: number,
    size: number,
    headers: Record<string, string> = {}
  ): { response: Response; pulled: () => number; cancel: ReturnType<typeof vi.fn> } {
    let pulled = 0
    const cancel = vi.fn()
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= chunks) return controller.close()
          pulled++
          controller.enqueue(new Uint8Array(size).fill(0x61))
        },
        cancel
      }),
      { headers: { 'content-type': 'text/plain', ...headers } }
    )
    return { response, pulled: () => pulled, cancel }
  }

  it('UF-S1 Content-Length 超过上限：不读响应体就失败', async () => {
    const { response, pulled, cancel } = chunked(10, 1024, {
      'content-length': String(MAX_RESPONSE_BYTES + 1)
    })
    await expect(readUrlContent(URL_, options(fetchSeq(response)))).rejects.toThrow(TOO_LARGE)
    expect(cancel).toHaveBeenCalledTimes(1)
    // ReadableStream 的默认高水位可能先拉一块；反正远不到 10 块
    expect(pulled()).toBeLessThanOrEqual(1)
  })

  it('UF-S2 Content-Length 恰好等于上限：不算超', async () => {
    const body = new Uint8Array(MAX_RESPONSE_BYTES).fill(0x61)
    const result = await readUrlContent(
      URL_,
      options(
        fetchSeq(
          respond(body, 'text/plain', { headers: { 'content-length': String(body.length) } })
        )
      )
    )
    expect(textOf(result).length).toBe(`URL: ${URL_} (text/plain)\n\n`.length + body.length)
  })

  it('UF-S3 没有 Content-Length：边读边数，超了就停', async () => {
    const mb = 1024 * 1024
    const { response, pulled, cancel } = chunked(50, mb)
    await expect(readUrlContent(URL_, options(fetchSeq(response)))).rejects.toThrow(TOO_LARGE)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(pulled()).toBeLessThan(10)
  })

  it('UF-S4 Content-Length 说得小（压缩后的大小）：仍按读到的字节数算', async () => {
    const { response } = chunked(7, 1024 * 1024, { 'content-length': '1000' })
    await expect(readUrlContent(URL_, options(fetchSeq(response)))).rejects.toThrow(TOO_LARGE)
  })

  it('UF-S5 恰好读到上限：不算超；多一个字节就超', async () => {
    const exact = new Uint8Array(MAX_RESPONSE_BYTES).fill(0x61)
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(exact, 'text/plain'))))
    ).resolves.toBeDefined()

    const over = new Uint8Array(MAX_RESPONSE_BYTES + 1).fill(0x61)
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(over, 'text/plain'))))
    ).rejects.toThrow(TOO_LARGE)
  })

  it('UF-S6 超限的响应体不进错误，也不会交给转换器、不渲染', async () => {
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const { response } = chunked(7, 1024 * 1024)
    const error = await readUrlContent(
      URL_,
      options(fetchSeq(response), { convert, render })
    ).catch((e: Error) => e)
    expect((error as Error).message).toBe(TOO_LARGE.message)
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })
})

describe('状态码', () => {
  const refusedMessage = (status: number): string =>
    `HTTP ${status} from ${URL_}. The site refused the request, often because it blocks automated clients. ${HINT_FULL}`

  it.each([401, 403, 503])('UF-V1 %d：渲染出够一页的正文就用它', async (status) => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(300) }))
    const signal = new AbortController().signal
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond('blocked', HTML, { status })), { render, signal })
    )
    expect(render).toHaveBeenCalledTimes(1)
    expect(render.mock.calls[0]).toEqual([URL_, signal])
    expect(textOf(result)).toBe(`URL: ${URL_} — T — converted to Markdown\n\n${'a'.repeat(300)}`)
    expect(result.details).toMatchObject({ converted: true })
  })

  it.each([401, 403, 503])(
    'UF-V2 %d：渲染出来不到 300 个字（验证页）→ 拒绝的错误',
    async (status) => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(299) }))
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond('blocked', HTML, { status })), { render }))
      ).rejects.toThrow(new Error(refusedMessage(status)))
    }
  )

  it.each([
    ['返回 null', async () => null],
    ['抛错', async () => Promise.reject(new Error(`render broke ${SECRET}`))],
    ['没有文字', async () => ({ html: EMPTY_PAGE })]
  ])('UF-V3 渲染%s → 拒绝的错误，不提渲染的原因', async (_name, impl) => {
    const render = vi.fn(impl) as unknown as UrlRenderer
    const error = await readUrlContent(
      URL_,
      options(fetchSeq(respond(SECRET, HTML, { status: 401 })), { render })
    ).catch((e: Error) => e)
    expect((error as Error).message).toBe(refusedMessage(401))
  })

  it('UF-V4 没有注入 render：拒绝的错误', async () => {
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond('no', HTML, { status: 503 }))))
    ).rejects.toThrow(new Error(refusedMessage(503)))
  })

  it.each([429, 451])('UF-V5 %d：不渲染，拒绝的错误', async (status) => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond('no', HTML, { status })), { render }))
    ).rejects.toThrow(new Error(refusedMessage(status)))
    expect(render).not.toHaveBeenCalled()
  })

  it('UF-V6 拒绝的错误：有状态码、refused、整句提示（ShuviX 的浏览器），不提 browser tools，没写具体工具名，没有响应体', async () => {
    const error = await readUrlContent(
      URL_,
      options(fetchSeq(respond(SECRET, HTML, { status: 429 })))
    ).catch((e: Error) => e)
    const message = (error as Error).message
    expect(message).toContain('429')
    expect(message).toContain('refused')
    expect(message).toContain(HINT_FULL)
    expect(message).not.toContain('browser tools')
    expect(message).not.toMatch(/mcp__|open_tab|navigate|snapshot|read_page|evaluate/)
    expect(message).not.toContain(SECRET)
  })

  it.each([400, 402, 404, 405, 410, 418, 500, 502, 504])(
    'UF-V7 %d：恰好一句 HTTP，不渲染',
    async (status) => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
      const fetch = fetchSeq(respond(SECRET, HTML, { status }))
      const error = await readUrlContent(URL_, options(fetch, { render })).catch((e: Error) => e)
      expect((error as Error).message).toBe(`HTTP ${status} from ${URL_}.`)
      expect(render).not.toHaveBeenCalled()
    }
  )

  it('UF-V8 拒绝的响应体不读：流被取消', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(utf8('x')), cancel })
    await expect(
      readUrlContent(URL_, options(fetchSeq(new Response(body, { status: 404 }))))
    ).rejects.toThrow('HTTP 404')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('UF-V9 403 两次都拒绝再渲染：两次请求 + 一次渲染，顺序对', async () => {
    const order: string[] = []
    const fetch = vi.fn<UrlFetch>(async () => {
      order.push('fetch')
      return respond('no', HTML, { status: 403 })
    })
    const render = vi.fn<UrlRenderer>(async () => {
      order.push('render')
      return { html: page(400) }
    })
    await readUrlContent(URL_, options(fetch, { render }))
    expect(order).toEqual(['fetch', 'fetch', 'render'])
  })

  it('UF-V10 渲染的 HTML 按 UTF-8 交给转换器，带请求的地址', async () => {
    const { convert, seen } = spyConvert('b'.repeat(400))
    const render = vi.fn<UrlRenderer>(async () => ({ html: '<html><p>中文</p></html>' }))
    await readUrlContent(
      URL_,
      options(fetchSeq(respond('no', HTML, { status: 503 })), { render, convert })
    )
    expect(seen[0].type).toBe('text/html; charset=utf-8')
    expect(seen[0].url).toBe(URL_)
    expect(seen[0].bytes.toString('utf-8')).toBe('<html><p>中文</p></html>')
  })

  it('UF-V11 只有链接地址和图片撑起来的长度不算正文', async () => {
    const links = Array.from(
      { length: 40 },
      (_, i) =>
        `<a href="https://example.test/${'x'.repeat(20)}${i}">l</a><img src="/i${i}.png" alt="">`
    ).join(' ')
    const render = vi.fn<UrlRenderer>(async () => ({
      html: `<html><body>${links}</body></html>`
    }))
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond('no', HTML, { status: 403 })), { render }))
    ).rejects.toThrow(new Error(refusedMessage(403)))
  })
})

describe('空页面与几乎没字的页面', () => {
  const NO_TEXT = `the page at ${URL_} has no readable text. ${HINT}`

  describe('Markdown 是空的', () => {
    it('UF-E1 渲染出文字就用它；不到 300 字带 note', async () => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(5) }))
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(EMPTY_PAGE, HTML)), { render })
      )
      expect(render).toHaveBeenCalledTimes(1)
      const text = textOf(result)
      expect(text.startsWith(`URL: ${URL_} — T — converted to Markdown\n\n${NOTE_START}`)).toBe(
        true
      )
      expect(text.endsWith('\n\naaaaa')).toBe(true)
    })

    it('UF-E2 渲染出够多的字：不带 note', async () => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(300) }))
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(EMPTY_PAGE, HTML)), { render })
      )
      expect(textOf(result)).toBe(`URL: ${URL_} — T — converted to Markdown\n\n${'a'.repeat(300)}`)
    })

    it.each([
      ['渲染也是空的', async () => ({ html: EMPTY_PAGE })],
      ['返回 null', async () => null],
      ['抛错', async () => Promise.reject(new Error('window died'))]
    ])('UF-E3 %s → no readable text', async (_name, impl) => {
      const render = vi.fn(impl) as unknown as UrlRenderer
      const error = await readUrlContent(
        URL_,
        options(fetchSeq(respond(EMPTY_PAGE, HTML)), { render })
      ).catch((e: Error) => e)
      expect((error as Error).message).toBe(
        `the page at ${URL_} has no readable text. ${HINT_FULL}`
      )
      expect((error as Error).message).not.toContain('browser tools')
      expect((error as Error).message).not.toContain('window died')
    })

    it('UF-E4 没有注入 render：no readable text', async () => {
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond(EMPTY_PAGE, HTML))))
      ).rejects.toThrow(NO_TEXT)
    })

    it('UF-E5 转换器抛错的 HTML 也算没拿到正文：错误里没有它的话', async () => {
      const convert = vi.fn<UrlConverter>(async () => {
        throw new Error(`could not ${SECRET}`)
      })
      const error = await readUrlContent(
        URL_,
        options(fetchSeq(respond(page(500), HTML)), { convert })
      ).catch((e: Error) => e)
      expect((error as Error).message.startsWith(NO_TEXT)).toBe(true)
      expect((error as Error).message).not.toContain(SECRET)
    })

    it('UF-E6 空的 HTML 响应（0 字节，类型是 HTML）也走这条', async () => {
      const render = vi.fn<UrlRenderer>(async () => null)
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond(new Uint8Array(0), HTML)), { render }))
      ).rejects.toThrow(NO_TEXT)
      expect(render).toHaveBeenCalledTimes(1)
    })
  })

  describe('至少 4096 字节、不到 300 个字', () => {
    const THIN = paddedPage(20, 8000)
    it('UF-M1 渲染出更多的字（够 300）：用渲染的，不带 note', async () => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(300, 'b') }))
      const result = await readUrlContent(URL_, options(fetchSeq(respond(THIN, HTML)), { render }))
      expect(textOf(result)).toBe(`URL: ${URL_} — T — converted to Markdown\n\n${'b'.repeat(300)}`)
    })

    it('UF-M2 渲染出更多的字（仍不够 300）：用渲染的，带 note', async () => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(21, 'b') }))
      const result = await readUrlContent(URL_, options(fetchSeq(respond(THIN, HTML)), { render }))
      const text = textOf(result)
      expect(text).toContain(NOTE_START)
      expect(text.endsWith(`\n\n${'b'.repeat(21)}`)).toBe(true)
    })

    it.each([
      ['一样多', async () => ({ html: page(20, 'b') })],
      ['更少', async () => ({ html: page(3, 'b') })],
      ['没有文字', async () => ({ html: EMPTY_PAGE })],
      ['返回 null', async () => null],
      ['抛错', async () => Promise.reject(new Error('boom'))]
    ])('UF-M3 渲染%s：回抓到的页面，note 夹在头和正文之间', async (_name, impl) => {
      const render = vi.fn(impl) as unknown as UrlRenderer
      const result = await readUrlContent(URL_, options(fetchSeq(respond(THIN, HTML)), { render }))
      const text = textOf(result)
      expect(text.startsWith(`URL: ${URL_} — T — converted to Markdown\n\n${NOTE_START}`)).toBe(
        true
      )
      expect(text).toContain(HINT_FULL)
      expect(text).not.toContain('browser tools')
      expect(text.endsWith(`\n\n${'a'.repeat(20)}`)).toBe(true)
      expect(render).toHaveBeenCalledTimes(1)
    })

    it('UF-M4 没有注入 render：回抓到的页面，带 note', async () => {
      const result = await readUrlContent(URL_, options(fetchSeq(respond(THIN, HTML))))
      expect(textOf(result)).toContain(NOTE_START)
    })

    it('UF-M5 阈值：恰好 4096 字节、299 个字算；4095 字节不算', async () => {
      const render = vi.fn<UrlRenderer>(async () => null)
      const at = paddedPage(299, 4096)
      expect(Buffer.byteLength(at)).toBe(4096)
      const atResult = await readUrlContent(URL_, options(fetchSeq(respond(at, HTML)), { render }))
      expect(render).toHaveBeenCalledTimes(1)
      expect(textOf(atResult)).toContain(NOTE_START)

      render.mockClear()
      const below = paddedPage(299, 4095)
      const belowResult = await readUrlContent(
        URL_,
        options(fetchSeq(respond(below, HTML)), { render })
      )
      // 渲染照样有（网页总是渲染）；只是不算「几乎没字」，不带 note
      expect(render).toHaveBeenCalledTimes(1)
      expect(textOf(belowResult)).not.toContain(NOTE_START)
    })

    it('UF-M6 阈值：够 300 个字就不算几乎没字（再大也一样）：渲染没拿到 → 请求到的页面，不带 note', async () => {
      const render = vi.fn<UrlRenderer>(async () => null)
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(paddedPage(300, 100_000), HTML)), { render })
      )
      expect(render).toHaveBeenCalledTimes(1)
      expect(textOf(result)).not.toContain(NOTE_START)
      expect(textOf(result)).toContain('a'.repeat(300))
    })

    it('UF-M7 非 HTML 的短文本：不算几乎没字，不渲染', async () => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
      const body = `${' '.repeat(10_000)}x`
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(body, 'text/plain')), { render })
      )
      expect(render).not.toHaveBeenCalled()
      expect(textOf(result)).not.toContain(NOTE_START)
    })

    it('UF-M8 feed 转出来很短：也不算几乎没字，不渲染也不带 note', async () => {
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
      const { convert } = spyConvert('short')
      const body = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><!-- ${'x'.repeat(10_000)} --></channel></rss>`
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(body, 'application/rss+xml')), { render, convert })
      )
      expect(render).not.toHaveBeenCalled()
      expect(textOf(result)).not.toContain(NOTE_START)
    })
  })
})

describe('网页总是再渲染一遍：渲染出的文字比请求到的多才用它', () => {
  /** 标题不同的两份：看结果用的是哪一份 */
  const titled = (title: string, n: number, ch: string): string =>
    `<!doctype html><html><head><title>${title}</title></head><body><p>${ch.repeat(n)}</p></body></html>`
  const N = 400
  const FETCHED = titled('Fetched', N, 'a')
  const fetchedText = `URL: ${URL_} — Fetched — converted to Markdown\n\n${'a'.repeat(N)}`

  it('UF-P1 渲染多一个字：用渲染的那份（标题也是它的），不带 note', async () => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: titled('Rendered', N + 1, 'b') }))
    const result = await readUrlContent(URL_, options(fetchSeq(respond(FETCHED, HTML)), { render }))
    expect(render).toHaveBeenCalledTimes(1)
    expect(textOf(result)).toBe(
      `URL: ${URL_} — Rendered — converted to Markdown\n\n${'b'.repeat(N + 1)}`
    )
    expect(result.details).toEqual({
      type: 'read',
      format: 'URL',
      converted: true,
      truncated: false,
      url: URL_
    })
  })

  it.each([
    ['一样多（字不同）', async () => ({ html: titled('Rendered', N, 'b') })],
    ['少一个字', async () => ({ html: titled('Rendered', N - 1, 'b') })],
    ['没有文字', async () => ({ html: EMPTY_PAGE })],
    ['返回 null', async () => null],
    ['抛错', async () => Promise.reject(new Error(`window died ${SECRET}`))]
  ])('UF-P2 渲染%s：用请求到的那份（标题也是它的），不带 note', async (_name, impl) => {
    const render = vi.fn(impl) as unknown as UrlRenderer
    const result = await readUrlContent(URL_, options(fetchSeq(respond(FETCHED, HTML)), { render }))
    expect(render).toHaveBeenCalledTimes(1)
    expect(textOf(result)).toBe(fetchedText)
  })

  it('UF-P3 渲染的那份转换器转不出来：用请求到的那份', async () => {
    let calls = 0
    const convert = vi.fn<UrlConverter>(async () => {
      if (++calls > 1) throw new Error(`could not ${SECRET}`)
      return { title: 'Fetched', markdown: 'a'.repeat(N) }
    })
    const render = vi.fn<UrlRenderer>(async () => ({ html: titled('Rendered', 5000, 'b') }))
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(FETCHED, HTML)), { render, convert })
    )
    expect(convert).toHaveBeenCalledTimes(2)
    expect(textOf(result)).toBe(fetchedText)
  })

  it('UF-P4 比的是可见文字，不是字节：渲染的那份大得多、字却更少 → 用请求到的', async () => {
    const links = Array.from(
      { length: 200 },
      (_, i) =>
        `<a href="https://example.test/${'x'.repeat(40)}${i}">l</a><img src="/i${i}.png" alt="">`
    ).join(' ')
    const html = `<!doctype html><html><head><title>Rendered</title></head><body>${links}</body></html>`
    expect(Buffer.byteLength(html)).toBeGreaterThan(Buffer.byteLength(FETCHED) * 5)
    const render = vi.fn<UrlRenderer>(async () => ({ html }))
    const result = await readUrlContent(URL_, options(fetchSeq(respond(FETCHED, HTML)), { render }))
    expect(textOf(result)).toBe(fetchedText)
  })

  it('UF-P5 小页面（不到 4 KB、50 个字，自己不带 note）：渲染出 60 个字 → 用渲染的，带 note', async () => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(60, 'b') }))
    const small = page(50)
    expect(Buffer.byteLength(small)).toBeLessThan(4096)
    const result = await readUrlContent(URL_, options(fetchSeq(respond(small, HTML)), { render }))
    const text = textOf(result)
    expect(text.startsWith(`URL: ${URL_} — T — converted to Markdown\n\n${NOTE_START}`)).toBe(true)
    expect(text.endsWith(`\n\n${'b'.repeat(60)}`)).toBe(true)

    // 对照：渲染没拿到时，这份小页面自己不带 note
    const plain = await readUrlContent(
      URL_,
      options(fetchSeq(respond(small, HTML)), { render: async () => null })
    )
    expect(textOf(plain)).toBe(`URL: ${URL_} — T — converted to Markdown\n\n${'a'.repeat(50)}`)
  })

  it('UF-P6 先后：请求 → 读完响应体、转完请求到的那份 → 渲染 → 转渲染的那份', async () => {
    const order: string[] = []
    const fetch = vi.fn<UrlFetch>(async () => {
      order.push('fetch')
      return respond(FETCHED, HTML)
    })
    const convert = vi.fn<UrlConverter>(async () => {
      order.push('convert')
      return { title: null, markdown: 'a'.repeat(N) }
    })
    const render = vi.fn<UrlRenderer>(async () => {
      order.push('render')
      return { html: page(N + 1) }
    })
    await readUrlContent(URL_, options(fetch, { render, convert }))
    expect(order).toEqual(['fetch', 'convert', 'render', 'convert'])
  })

  it('UF-P7 没有注入 render：普通网页照常返回，不报错', async () => {
    const result = await readUrlContent(URL_, options(fetchSeq(respond(FETCHED, HTML))))
    expect(textOf(result)).toBe(fetchedText)
  })

  const RSS =
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><item><title>A</title><description>D</description></item></channel></rss>'
  const NOTEBOOK = JSON.stringify({
    cells: [{ cell_type: 'markdown', source: ['# Note'] }],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5
  })

  it.each([
    ['JSON', URL_, '{"a":1}', 'application/json'],
    ['纯文本', URL_, 'hello', 'text/plain'],
    ['Markdown', URL_, '# hi', 'text/markdown'],
    ['XML（不是 feed）', URL_, '<?xml version="1.0"?><root><a>1</a></root>', 'application/xml'],
    ['feed', URL_, RSS, 'application/rss+xml'],
    ['notebook', 'https://example.test/a.ipynb', NOTEBOOK, 'application/json'],
    ['没有类型、嗅探成文本', URL_, 'just some text', undefined],
    ['octet-stream、嗅探成文本', URL_, 'just some text', 'application/octet-stream']
  ])('UF-P8 %s：不渲染', async (_name, url, body, type) => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(5000) }))
    const result = await readUrlContent(url, options(fetchSeq(respond(body, type)), { render }))
    expect(render).not.toHaveBeenCalled()
    expect(textOf(result)).not.toContain('a'.repeat(5000))
  })

  it('UF-P8 图片：不渲染，转不了的错误', async () => {
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(5000) }))
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(png, 'image/png')), { render }))
    ).rejects.toThrow(`could not convert image/png from ${URL_}`)
    expect(render).not.toHaveBeenCalled()
  })

  it('UF-P9 没有类型、嗅探成 HTML：渲染一次', async () => {
    const render = vi.fn<UrlRenderer>(async () => null)
    await readUrlContent(URL_, options(fetchSeq(respond(FETCHED)), { render }))
    expect(render).toHaveBeenCalledTimes(1)
  })
})

describe('提示：read 用的是 ShuviX 的浏览器', () => {
  const PARTS = [
    'Calling read again right now will not help',
    "read loads pages with ShuviX's browser",
    "open this address in ShuviX's browser",
    'sign in or pass the check',
    'after that read can load it'
  ]
  const expectHint = (text: string): void => {
    for (const part of PARTS) expect(text).toContain(part)
    expect(text).not.toContain('browser tools')
    expect(text).not.toContain(SECRET)
  }
  const failure = async (fetch: UrlFetch, render?: UrlRenderer): Promise<string> =>
    ((await readUrlContent(URL_, options(fetch, { render })).catch((e: Error) => e)) as Error)
      .message

  it('UF-N1 403（渲染也没拿到）、429、读不出文字：都带整句提示，没有响应体', async () => {
    expectHint(await failure(fetchSeq(respond(SECRET, HTML, { status: 403 })), async () => null))
    expectHint(await failure(fetchSeq(respond(SECRET, HTML, { status: 429 }))))
    expectHint(await failure(fetchSeq(respond(EMPTY_PAGE, HTML)), async () => null))
  })

  it('UF-N2 几乎没字的 note 里也是这句', async () => {
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(paddedPage(20, 8000), HTML)), { render: async () => null })
    )
    expectHint(textOf(result))
    expect(textOf(result)).toContain(NOTE_START)
  })

  it.each([404, 500])('UF-N3 %d：没有提示', async (status) => {
    const message = await failure(fetchSeq(respond(SECRET, HTML, { status })))
    expect(message).toBe(`HTTP ${status} from ${URL_}.`)
  })
})

describe('visibleTextLength', () => {
  it.each([
    ['纯文字', 'abc', 3],
    ['空白不算', ' a \n b\t', 2],
    ['图片不算', 'a![alt text](https://x.test/i.png)b', 2],
    ['链接只算文字', '[label](https://x.test/long/path)', 5],
    ['带 title 的链接', '[l](https://a.test/x "https://a.test/x")', 1],
    ['中文按字符算', '中文', 2],
    ['空', '', 0]
  ])('%s', (_name, markdown, length) => {
    expect(visibleTextLength(markdown)).toBe(length)
  })
})

describe('网络失败', () => {
  it('UF-W1 错误链展开：fetch failed <- 真正的原因（带 code）', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
      code: 'ECONNREFUSED'
    })
    const fetch = fetchSeq(new TypeError('fetch failed', { cause }))
    const error = (await readUrlContent(URL_, options(fetch)).catch((e: Error) => e)) as Error
    expect(error.message).toBe('fetch failed <- connect ECONNREFUSED 127.0.0.1:1 (ECONNREFUSED)')
    expect(error.cause).toBeInstanceOf(TypeError)
  })

  it('UF-W2 net::ERR_* 这种一层的错误原样', async () => {
    const fetch = fetchSeq(new Error('net::ERR_NAME_NOT_RESOLVED'))
    await expect(readUrlContent(URL_, options(fetch))).rejects.toThrow(
      new Error('net::ERR_NAME_NOT_RESOLVED')
    )
  })

  it('UF-W3 重试那一次失败也一样', async () => {
    const fetch = fetchSeq(respond('no', HTML, { status: 403 }), new Error('net::ERR_FAILED'))
    await expect(readUrlContent(URL_, options(fetch))).rejects.toThrow(new Error('net::ERR_FAILED'))
  })

  it('UF-W4 读响应体时断开：同样展开', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => c.error(new Error('net::ERR_CONNECTION_RESET'))
    })
    await expect(readUrlContent(URL_, options(fetchSeq(new Response(stream))))).rejects.toThrow(
      new Error('net::ERR_CONNECTION_RESET')
    )
  })

  it('UF-W5 describeFailure：字符串 / 环形 cause / 深度封顶', () => {
    expect(describeFailure('boom')).toBe('boom')
    const a: Error & { cause?: unknown } = new Error('a')
    a.cause = a
    expect(describeFailure(a)).toBe('a <- a <- a <- a <- a')
    expect(describeFailure(new Error('x', { cause: new Error('y') }))).toBe('x <- y')
    expect(describeFailure(Object.assign(new Error('x'), { code: 7 }))).toBe('x')
  })
})

describe('超时', () => {
  const TIMED_OUT = new Error(`timed out after 30s: ${URL_}`)

  it('UF-O1 等响应头时超时', async () => {
    const timeout = controlledTimeout()
    const { fetch, started } = hangingFetch()
    const pending = readUrlContent(URL_, options(fetch))
    await started
    timeout.abort(new DOMException('timed out', 'TimeoutError'))
    await expect(pending).rejects.toThrow(TIMED_OUT)
    expect(AbortSignal.timeout).toHaveBeenCalledWith(URL_FETCH_TIMEOUT_MS)
    expect(URL_FETCH_TIMEOUT_MS).toBe(30_000)
  })

  it('UF-O2 读响应体时超时', async () => {
    const timeout = controlledTimeout()
    const { fetch, started } = stallingFetch()
    const pending = readUrlContent(URL_, options(fetch))
    await started
    timeout.abort(new DOMException('timed out', 'TimeoutError'))
    await expect(pending).rejects.toThrow(TIMED_OUT)
  })

  it('UF-O3 带着用户 signal 时超时也生效（两个 signal 合在一起）', async () => {
    const timeout = controlledTimeout()
    const { fetch, started } = hangingFetch()
    const pending = readUrlContent(URL_, options(fetch, { signal: new AbortController().signal }))
    await started
    timeout.abort(new DOMException('timed out', 'TimeoutError'))
    await expect(pending).rejects.toThrow(TIMED_OUT)
  })

  it('UF-O4 两个都到了：算用户中止', async () => {
    const timeout = controlledTimeout()
    const user = new AbortController()
    const { fetch, started } = hangingFetch()
    const pending = readUrlContent(URL_, options(fetch, { signal: user.signal }))
    await started
    user.abort()
    timeout.abort()
    await expect(pending).rejects.toThrow(new Error(ABORTED))
  })
})

describe('用户中止', () => {
  const abortedExactly = async (work: Promise<unknown>, message = ABORTED): Promise<void> => {
    const error = (await work.then(
      () => new Error('expected a rejection'),
      (e: Error) => e
    )) as Error
    expect(error.message).toBe(message)
  }

  it('UF-A1 已经中止：不发请求', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetch = fetchSeq(respond('x', 'text/plain'))
    await abortedExactly(readUrlContent(URL_, options(fetch, { signal: controller.signal })))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('UF-A2 abortError 用调用方给的文字', async () => {
    const controller = new AbortController()
    controller.abort()
    await abortedExactly(
      readUrlContent(
        URL_,
        options(fetchSeq(respond('x')), { signal: controller.signal, abortError: 'Stopped' })
      ),
      'Stopped'
    )
  })

  it('UF-A3 等响应头时中止', async () => {
    const controller = new AbortController()
    const { fetch, started } = hangingFetch()
    const pending = readUrlContent(URL_, options(fetch, { signal: controller.signal }))
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  it('UF-A4 读响应体时中止', async () => {
    const controller = new AbortController()
    const { fetch, started } = stallingFetch()
    const pending = readUrlContent(URL_, options(fetch, { signal: controller.signal }))
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  /** render 收到 signal 之后按它的结局走；render 是在拒绝路径（403）上被调的 */
  const renderAborted = (
    outcome: () => Promise<{ html: string } | null>
  ): {
    controller: AbortController
    started: Promise<void>
    render: ReturnType<typeof vi.fn<UrlRenderer>>
  } => {
    const controller = new AbortController()
    let entered: () => void = () => {}
    const started = new Promise<void>((r) => (entered = r))
    const render = vi.fn<UrlRenderer>(async (_url, signal) => {
      entered()
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true })
      )
      return outcome()
    })
    return { controller, started, render }
  }

  it.each([
    ['回 null（真 renderPage 的样子）', async () => null],
    ['抛错', async () => Promise.reject(new Error('Object has been destroyed'))],
    ['还是把页面带回来了', async () => ({ html: page(1000) })]
  ])('UF-A5 拒绝路径上渲染时中止：渲染%s → 恰好是中止错误，不是 HTTP 403', async (_n, outcome) => {
    const { controller, started, render } = renderAborted(outcome)
    const { convert } = spyConvert()
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond('no', HTML, { status: 403 })), {
        render,
        convert,
        signal: controller.signal
      })
    )
    await started
    controller.abort()
    await abortedExactly(pending)
    expect(convert).not.toHaveBeenCalled()
  })

  it('UF-A6 空页面渲染时中止：不是 no readable text', async () => {
    const { controller, started, render } = renderAborted(async () => null)
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond(EMPTY_PAGE, HTML)), { render, signal: controller.signal })
    )
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  it('UF-A7 几乎没字的页面渲染时中止：不回抓到的页面', async () => {
    const { controller, started, render } = renderAborted(async () => null)
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond(paddedPage(20, 8000), HTML)), { render, signal: controller.signal })
    )
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  it('UF-A7b 普通网页（够多的字）渲染时中止：不回请求到的页面', async () => {
    const { controller, started, render } = renderAborted(async () => null)
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond(page(500), HTML)), { render, signal: controller.signal })
    )
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  it('UF-A7c 普通网页：渲染回来时已经中止（渲染自己没理会 signal）→ 中止错误，不回任何一份', async () => {
    const controller = new AbortController()
    const render = vi.fn<UrlRenderer>(async () => {
      controller.abort()
      return { html: page(5000, 'b') }
    })
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond(page(500), HTML)), { render, signal: controller.signal })
    )
    await abortedExactly(pending)
  })

  const neverConvert = (): {
    convert: UrlConverter
    started: Promise<void>
  } => {
    let entered: () => void = () => {}
    const started = new Promise<void>((r) => (entered = r))
    return {
      started,
      convert: () => {
        entered()
        return new Promise(() => {})
      }
    }
  }

  it.each([
    ['HTML', page(500), HTML],
    ['feed', '<rss><channel/></rss>', 'application/rss+xml']
  ])('UF-A8 转换器永远不回（%s）时中止', async (_name, body, type) => {
    const controller = new AbortController()
    const { convert, started } = neverConvert()
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond(body, type)), { convert, signal: controller.signal })
    )
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  it('UF-A9 转换渲染结果时永远不回，中止', async () => {
    const controller = new AbortController()
    const { convert, started } = neverConvert()
    const pending = readUrlContent(
      URL_,
      options(fetchSeq(respond('no', HTML, { status: 503 })), {
        convert,
        render: async () => ({ html: page(400) }),
        signal: controller.signal
      })
    )
    await started
    controller.abort()
    await abortedExactly(pending)
  })

  it('UF-A10 转换器抛错的同时已中止：恰好是中止错误', async () => {
    const controller = new AbortController()
    const convert = vi.fn<UrlConverter>(async () => {
      controller.abort()
      throw new Error('conversion failed')
    })
    await abortedExactly(
      readUrlContent(
        URL_,
        options(fetchSeq(respond(page(500), HTML)), { convert, signal: controller.signal })
      )
    )
  })

  it('UF-A11 转换完才发现已中止：不返回结果', async () => {
    const controller = new AbortController()
    const convert = vi.fn<UrlConverter>(async () => {
      controller.abort()
      return { markdown: '# done' }
    })
    await abortedExactly(
      readUrlContent(
        URL_,
        options(fetchSeq(respond(page(500), HTML)), { convert, signal: controller.signal })
      )
    )
  })

  it('UF-A12 中止的错误里没有地址、没有 cause', async () => {
    const controller = new AbortController()
    const { fetch, started } = hangingFetch()
    const pending = readUrlContent(URL_, options(fetch, { signal: controller.signal }))
    await started
    controller.abort()
    const error = (await pending.catch((e: Error) => e)) as Error
    expect(error.message).toBe(ABORTED)
    expect(error.cause).toBeUndefined()
  })
})

describe('classifyBody：没有类型时的 PDF', () => {
  it.each(['', 'application/octet-stream'])('类型 %j、全是文本字节的 %%PDF 算二进制', (type) => {
    expect(classifyBody(type, Buffer.from('%PDF-1.4\nplain ascii body\n'))).toBe('binary')
  })
})

describe('图片（文件头）', () => {
  /** PNG 的完整 8 字节签名 */
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  /** 签名 + 一段 IHDR 的样子；带 NUL，嗅探时一定算二进制 */
  const PNG = Buffer.concat([
    PNG_SIG,
    Buffer.from([0, 0, 0, 13]),
    Buffer.from('IHDR'),
    Buffer.from([0, 0, 0, 40, 0, 0, 0, 24, 8, 2, 0, 0, 0])
  ])
  const JPEG = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
    Buffer.from('JFIF\0'),
    Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0])
  ])
  const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0x80, 0, 0])])
  const WEBP = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x24, 0, 0, 0]),
    Buffer.from('WEBP'),
    Buffer.from('VP8 '),
    Buffer.alloc(8)
  ])
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect/></svg>'
  const SENTINEL = {
    content: [{ type: 'text' as const, text: 'IMAGE-SENTINEL' }],
    details: { type: 'read' as const, format: 'PNG', truncated: false }
  }
  const failed = (type: string): Error =>
    new Error(
      `could not convert ${type} from ${URL_}. Download it in the execution environment (e.g. via curl in bash) and inspect it with CLI tools.`
    )

  const readerSpy = (): ReturnType<typeof vi.fn<UrlImageReader>> =>
    vi.fn<UrlImageReader>(async () => SENTINEL)

  const abortedExactly = async (work: Promise<unknown>): Promise<void> => {
    const error = (await work.then(
      () => new Error('expected a rejection'),
      (e: Error) => e
    )) as Error
    expect(error.message).toBe(ABORTED)
  }

  describe('UF-I1 rasterImageMimeOf 认得的格式', () => {
    it.each([
      ['PNG 签名（8 字节）', PNG_SIG, 'image/png'],
      ['PNG 整个文件头', PNG, 'image/png'],
      ['JPEG FF D8 FF', Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'],
      ['GIF87a', Buffer.from('GIF87a'), 'image/gif'],
      ['GIF89a', Buffer.from('GIF89a'), 'image/gif'],
      ['WebP 恰好 12 字节', Buffer.from('RIFF\x24\0\0\0WEBP', 'latin1'), 'image/webp'],
      ['WebP 更长', WEBP, 'image/webp']
    ])('%s → %s', (_name, bytes, mime) => {
      expect(rasterImageMimeOf(bytes)).toBe(mime)
    })
  })

  describe('UF-I2 rasterImageMimeOf 不认的', () => {
    it.each([
      ['空', Buffer.alloc(0)],
      ['PNG 签名截到 7 字节', PNG_SIG.subarray(0, 7)],
      ['FF D8', Buffer.from([0xff, 0xd8])],
      ['FF D8 00', Buffer.from([0xff, 0xd8, 0x00])],
      ['GIF88a', Buffer.from('GIF88a')],
      ['GIF8', Buffer.from('GIF8')],
      ['RIFF????WAVE', Buffer.from('RIFF\x24\0\0\0WAVE', 'latin1')],
      ['RIFF????WEB（11 字节）', Buffer.from('RIFF\x24\0\0\0WEB', 'latin1')],
      ['BMP', Buffer.from('BM\x36\0\0\0\0\0\0\0', 'latin1')],
      ['SVG 文本', Buffer.from(SVG)],
      ['%PDF-1.7', Buffer.from('%PDF-1.7')],
      ['PK zip 头', Buffer.from('PK\x03\x04\x14\0\0\0', 'latin1')]
    ])('%s → null', (_name, bytes) => {
      expect(rasterImageMimeOf(bytes)).toBeNull()
    })
  })

  it.each([
    ['image/png', 'image/png'],
    ['application/octet-stream', 'application/octet-stream'],
    ['没有类型', undefined],
    ['image/jpeg（声明错了）', 'image/jpeg'],
    ['application/pdf（声明错了）', 'application/pdf']
  ])('UF-I3 真 PNG、类型 %s：交给 readImage，不转换不渲染', async (_name, type) => {
    const readImage = readerSpy()
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(PNG, type)), { readImage, convert, render })
    )
    expect(result).toBe(SENTINEL)
    expect(readImage).toHaveBeenCalledTimes(1)
    const [bytes, mime, url] = readImage.mock.calls[0]
    expect(Buffer.isBuffer(bytes)).toBe(true)
    expect(bytes.equals(PNG)).toBe(true)
    expect(mime).toBe('image/png')
    expect(url).toBe(URL_)
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it.each([
    ['JPEG', JPEG, 'image/jpeg'],
    ['GIF', GIF, 'image/gif'],
    ['WebP', WEBP, 'image/webp']
  ])('UF-I4 %s 声明成 octet-stream：按文件头定 mime', async (_name, body, mime) => {
    const readImage = readerSpy()
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(body, 'application/octet-stream')), { readImage, convert, render })
    )
    expect(result).toBe(SENTINEL)
    expect(readImage.mock.calls[0][0].equals(body)).toBe(true)
    expect(readImage.mock.calls[0][1]).toBe(mime)
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it.each([
    ['声明 image/jpeg、内容是 PNG', PNG, 'image/jpeg', 'image/png'],
    ['声明 image/webp、内容是 GIF', GIF, 'image/webp', 'image/gif']
  ])('UF-I5 %s：mime 跟文件头走', async (_name, body, type, mime) => {
    const readImage = readerSpy()
    await readUrlContent(URL_, options(fetchSeq(respond(body, type)), { readImage }))
    expect(readImage.mock.calls[0][1]).toBe(mime)
  })

  it.each(['text/html', 'application/xhtml+xml'])(
    'UF-I6 声明成 %s 的 PNG：照网页处理，不交给 readImage',
    async (type) => {
      const readImage = readerSpy()
      const render = vi.fn<UrlRenderer>(async () => null)
      // 真 markitdown 会把这些字节读成一段乱码文字；这里只看「走的是网页那条路」，转换器给空
      const { convert } = spyConvert('')
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond(PNG, type)), { readImage, render, convert }))
      ).rejects.toThrow(new Error(`the page at ${URL_} has no readable text. ${HINT_FULL}`))
      expect(convert).toHaveBeenCalledTimes(1)
      expect(readImage).not.toHaveBeenCalled()
      expect(render).toHaveBeenCalledTimes(1)
    }
  )

  it('UF-I7 声明成 text/plain 的 PNG：也按文件头交给 readImage', async () => {
    const readImage = readerSpy()
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(PNG, 'text/plain')), { readImage, convert, render })
    )
    expect(result).toBe(SENTINEL)
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(readImage.mock.calls[0][1]).toBe('image/png')
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  it.each([
    ['image/svg+xml', 'image/svg+xml', `URL: ${URL_} (image/svg+xml)\n\n${SVG}`],
    ['没有类型、嗅探成文本', undefined, `URL: ${URL_}\n\n${SVG}`]
  ])('UF-I8 SVG（%s）仍是文本，原样返回', async (_name, type, expected) => {
    const readImage = readerSpy()
    const { convert } = spyConvert()
    const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
    const result = await readUrlContent(
      URL_,
      options(fetchSeq(respond(SVG, type)), { readImage, convert, render })
    )
    expect(textOf(result)).toBe(expected)
    expect(result.details).toMatchObject({ converted: false })
    expect(readImage).not.toHaveBeenCalled()
    expect(convert).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
  })

  describe('UF-I9 不是图片的二进制：有 readImage 也不交', () => {
    it.each([
      ['image/png、两个字节', Buffer.from([1, 2]), 'image/png'],
      ['image/png、PNG 签名只有 7 字节', PNG_SIG.subarray(0, 7), 'image/png'],
      ['image/bmp', Buffer.from('BM\x36\0\0\0\0\0\0\0', 'latin1'), 'image/bmp']
    ])('%s：还是转不了的错误', async (_name, body, type) => {
      const readImage = readerSpy()
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond(body, type)), { readImage }))
      ).rejects.toThrow(failed(type))
      expect(readImage).not.toHaveBeenCalled()
    })

    it('%PDF：既不交 readImage 也不交转换器，直接报下载引导错误', async () => {
      const readImage = readerSpy()
      const { convert } = spyConvert('# Pdf text')
      await expect(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(Buffer.from('%PDF-1.7\0\xff', 'latin1'), 'application/pdf')), {
            readImage,
            convert
          })
        )
      ).rejects.toThrow(failed('application/pdf'))
      expect(readImage).not.toHaveBeenCalled()
      expect(convert).not.toHaveBeenCalled()
    })
  })

  describe('UF-I10 没注入 readImage：图片和其他二进制一样转不了', () => {
    it.each([
      ['JPEG', JPEG, 'image/jpeg'],
      ['GIF', GIF, 'image/gif'],
      ['WebP', WEBP, 'image/webp']
    ])('%s', async (_name, body, type) => {
      const { convert } = spyConvert()
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond(body, type)), { convert, render }))
      ).rejects.toThrow(failed(type))
      expect(convert).not.toHaveBeenCalled()
      expect(render).not.toHaveBeenCalled()
    })

    it('没有类型的 PNG：unknown type', async () => {
      const { convert } = spyConvert()
      const render = vi.fn<UrlRenderer>(async () => ({ html: page(1000) }))
      expect(classifyBody('', PNG)).toBe('binary')
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond(PNG)), { convert, render }))
      ).rejects.toThrow(failed('unknown type'))
      expect(convert).not.toHaveBeenCalled()
      expect(render).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['没有 signal', undefined],
    ['有一个不会中止的 signal', new AbortController().signal]
  ])('UF-I11 readImage 抛错（%s）：原样抛出', async (_name, signal) => {
    const readImage = vi.fn<UrlImageReader>(async () => Promise.reject(new Error('boom')))
    await expect(
      readUrlContent(URL_, options(fetchSeq(respond(PNG, 'image/png')), { readImage, signal }))
    ).rejects.toThrow(new Error('boom'))
  })

  describe('UF-I12 readImage 进行中中止：恰好是中止错误', () => {
    const run = async (
      outcome: (controller: AbortController) => Promise<typeof SENTINEL>
    ): Promise<void> => {
      const controller = new AbortController()
      let entered: () => void = () => {}
      const started = new Promise<void>((r) => (entered = r))
      const readImage = vi.fn<UrlImageReader>(async () => {
        entered()
        return outcome(controller)
      })
      const pending = readUrlContent(
        URL_,
        options(fetchSeq(respond(PNG, 'image/png')), { readImage, signal: controller.signal })
      )
      await started
      expect(readImage).toHaveBeenCalledTimes(1)
      controller.abort()
      await abortedExactly(pending)
    }

    it('readImage 永不结束', async () => {
      await run(() => new Promise<never>(() => {}))
    })

    it('中止之后 readImage 抛错', async () => {
      await run(
        (controller) =>
          new Promise<never>((_resolve, reject) =>
            controller.signal.addEventListener('abort', () => reject(new Error('late boom')), {
              once: true
            })
          )
      )
    })

    it('中止之后 readImage 还是返回了结果', async () => {
      await run(
        (controller) =>
          new Promise((resolve) =>
            controller.signal.addEventListener('abort', () => resolve(SENTINEL), { once: true })
          )
      )
    })
  })

  it('UF-I13 拿到响应时已经中止：中止错误，结果不返回', async () => {
    const controller = new AbortController()
    const readImage = readerSpy()
    const fetch: UrlFetch = async () => {
      controller.abort()
      return respond(PNG, 'image/png')
    }
    await abortedExactly(
      readUrlContent(URL_, options(fetch, { readImage, signal: controller.signal }))
    )
  })

  describe('UF-I14 拿不到正文的响应不交给 readImage', () => {
    it('403 + 渲染没拿到：拒绝的错误', async () => {
      const readImage = readerSpy()
      const render = vi.fn<UrlRenderer>(async () => null)
      await expect(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(PNG, 'image/png', { status: 403 })), { readImage, render })
        )
      ).rejects.toThrow(
        new Error(
          `HTTP 403 from ${URL_}. The site refused the request, often because it blocks automated clients. ${HINT_FULL}`
        )
      )
      expect(readImage).not.toHaveBeenCalled()
    })

    it('404：一句 HTTP 404', async () => {
      const readImage = readerSpy()
      await expect(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(PNG, 'image/png', { status: 404 })), { readImage })
        )
      ).rejects.toThrow(new Error(`HTTP 404 from ${URL_}.`))
      expect(readImage).not.toHaveBeenCalled()
    })

    it('Content-Length 超过上限：大小限制的错误', async () => {
      const readImage = readerSpy()
      await expect(
        readUrlContent(
          URL_,
          options(
            fetchSeq(
              respond(PNG, 'image/png', {
                headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) }
              })
            ),
            { readImage }
          )
        )
      ).rejects.toThrow(new Error('response is larger than the 5 MB limit'))
      expect(readImage).not.toHaveBeenCalled()
    })
  })
})

describe('正文清理（clean）', () => {
  /** urlFetch.ts 的 CLEANED_PAGE_NOTE（没导出，照抄原文） */
  const CLEAN_NOTE =
    "Note: the site's navigation, header, footer and sidebars were left out of this page.\n\n"
  const THIN_NOTE = `${NOTE_START} It may need a login or a security check, so its real content may be missing. ${HINT_FULL}\n\n`
  const HEAD = `URL: ${URL_} — converted to Markdown\n\n`
  const CLEANED = '<!doctype html><html><body><p>cleaned</p></body></html>'
  const CLEANED_F = '<!doctype html><html><body><p>cleaned-fetched</p></body></html>'
  const CLEANED_R = '<!doctype html><html><body><p>cleaned-rendered</p></body></html>'

  const cleanTo = (html: string | null): ReturnType<typeof vi.fn<UrlCleaner>> =>
    vi.fn<UrlCleaner>(async () => (html === null ? null : { html }))

  /** 按交给它的正文决定转成什么；记下每次的正文 */
  function convertBy(table: Record<string, string | Error>): {
    convert: ReturnType<typeof vi.fn<UrlConverter>>
    bodies: string[]
  } {
    const bodies: string[] = []
    const convert = vi.fn<UrlConverter>(async (response) => {
      const body = await response.clone().text()
      bodies.push(body)
      const out = table[body]
      if (out instanceof Error) throw out
      return { title: null, markdown: out ?? '# other' }
    })
    return { convert, bodies }
  }

  const abortedExactly = async (work: Promise<unknown>): Promise<void> => {
    const error = (await work.then(
      () => new Error('expected a rejection'),
      (e: Error) => e
    )) as Error
    expect(error.message).toBe(ABORTED)
  }

  describe('请求到的网页', () => {
    it('UF-C1 清理过的那份交给转换器，结果带 note，details 不变', async () => {
      const original = page(500)
      const clean = cleanTo(CLEANED)
      const { convert, seen } = spyConvert('# ok')
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(original, HTML)), { clean, convert })
      )
      expect(clean).toHaveBeenCalledTimes(1)
      expect(clean.mock.calls[0][0]).toBe(original)
      expect(convert).toHaveBeenCalledTimes(1)
      expect(seen[0].bytes.toString('utf-8')).toBe(CLEANED)
      expect(seen[0].type).toBe('text/html; charset=utf-8')
      expect(seen[0].url).toBe(URL_)
      expect(textOf(result)).toBe(`${HEAD}${CLEAN_NOTE}# ok`)
      expect(result.details).toEqual({
        type: 'read',
        format: 'URL',
        converted: true,
        truncated: false,
        url: URL_
      })
    })

    it('UF-C2 GBK 网页：clean 拿到的是解好码的字符串', async () => {
      const body = Buffer.concat([
        Buffer.from('<!doctype html><html><head></head><body><p>'),
        Buffer.from(GBK_ZHONGWEN),
        Buffer.from('</p></body></html>')
      ])
      const clean = cleanTo(null)
      const { convert } = spyConvert('# ok')
      await readUrlContent(
        URL_,
        options(fetchSeq(respond(body, 'text/html; charset=gbk')), { clean, convert })
      )
      expect(clean.mock.calls[0][0]).toContain('中文')
    })

    it('UF-C4 clean 回 null：转原文，不带 note', async () => {
      const original = page(500)
      const { convert, seen } = spyConvert('# ok')
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(original, HTML)), { clean: cleanTo(null), convert })
      )
      expect(convert).toHaveBeenCalledTimes(1)
      expect(seen[0].bytes.toString('utf-8')).toBe(original)
      expect(textOf(result)).toBe(`${HEAD}# ok`)
    })

    it('UF-C5 没注入 clean：转原文，不带 note', async () => {
      const original = page(500)
      const { convert, seen } = spyConvert('# ok')
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(original, HTML)), { convert })
      )
      expect(seen[0].bytes.toString('utf-8')).toBe(original)
      expect(textOf(result)).toBe(`${HEAD}# ok`)
    })

    it('UF-C6 clean 抛错（没中止）：不报错，转原文，不带 note', async () => {
      const original = page(500)
      const clean = vi.fn<UrlCleaner>(async () => Promise.reject(new Error('jsdom blew up')))
      const { convert, seen } = spyConvert('# ok')
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(original, HTML)), { clean, convert })
      )
      expect(seen[0].bytes.toString('utf-8')).toBe(original)
      expect(textOf(result)).toBe(`${HEAD}# ok`)
    })

    it('UF-C7 清理过的转不出字：先转清理的、再转原文，不带 note', async () => {
      const original = page(500)
      const { convert, bodies } = convertBy({ [CLEANED]: '', [original]: '# full' })
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(original, HTML)), { clean: cleanTo(CLEANED), convert })
      )
      expect(bodies).toEqual([CLEANED, original])
      expect(textOf(result)).toBe(`${HEAD}# full`)
    })

    it('UF-C8 转换器在清理过的那份上抛错：同样退回原文', async () => {
      const original = page(500)
      const { convert, bodies } = convertBy({
        [CLEANED]: new Error('conversion failed'),
        [original]: '# full'
      })
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(original, HTML)), { clean: cleanTo(CLEANED), convert })
      )
      expect(bodies).toEqual([CLEANED, original])
      expect(textOf(result)).toBe(`${HEAD}# full`)
    })

    it('UF-C10 清理的和原文都转不出字、没有 render：no readable text', async () => {
      const original = page(500)
      const { convert } = convertBy({ [CLEANED]: '', [original]: '' })
      await expect(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(original, HTML)), { clean: cleanTo(CLEANED), convert })
        )
      ).rejects.toThrow(`the page at ${URL_} has no readable text.`)
    })

    it('UF-C13 几乎没字又清理过：头、几乎没字的 note、清理的 note、正文，各一次、按这个顺序', async () => {
      const { convert } = spyConvert('short')
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(paddedPage(20, 8000), HTML)), {
          clean: cleanTo(CLEANED),
          convert
        })
      )
      const text = textOf(result)
      expect(text).toBe(`${HEAD}${THIN_NOTE}${CLEAN_NOTE}short`)
      expect(text.split(CLEAN_NOTE)).toHaveLength(2)
      expect(text.split(NOTE_START)).toHaveLength(2)
    })
  })

  describe('不是网页', () => {
    const PNG = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0, 0, 0, 13]),
      Buffer.from('IHDR'),
      Buffer.from([0, 0, 0, 40, 0, 0, 0, 24, 8, 2, 0, 0, 0])
    ])
    const SENTINEL = {
      content: [{ type: 'text' as const, text: 'IMAGE-SENTINEL' }],
      details: { type: 'read' as const, format: 'PNG', truncated: false }
    }

    it.each([
      ['text/plain', URL_, 'hello plain text', 'text/plain'],
      ['JSON', URL_, '{"a":1}', 'application/json'],
      [
        'RSS',
        URL_,
        '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title></channel></rss>',
        'application/rss+xml'
      ],
      ['.ipynb', 'https://example.test/a.ipynb', '{"cells":[]}', 'application/json'],
      ['PNG（readImage）', URL_, PNG, 'image/png']
    ])('UF-C14 %s：不调 clean，不带 note', async (_name, url, body, type) => {
      const clean = cleanTo(CLEANED)
      const { convert } = spyConvert('# ok')
      const readImage = vi.fn<UrlImageReader>(async () => SENTINEL)
      const result = await readUrlContent(
        url,
        options(fetchSeq(respond(body, type)), { clean, convert, readImage })
      )
      expect(clean).not.toHaveBeenCalled()
      expect(textOf(result)).not.toContain(CLEAN_NOTE)
    })

    it('UF-C14 %PDF：直接拒绝且不调 clean', async () => {
      const clean = cleanTo(CLEANED)
      const { convert } = spyConvert('# ok')
      await expect(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(Buffer.from('%PDF-1.4\0 body'), 'application/pdf')), {
            clean,
            convert
          })
        )
      ).rejects.toThrow(/could not convert application\/pdf/)
      expect(clean).not.toHaveBeenCalled()
      expect(convert).not.toHaveBeenCalled()
    })

    it('UF-C15 404、两次 403（没有 render）：不调 clean', async () => {
      const clean = cleanTo(CLEANED)
      await expect(
        readUrlContent(URL_, options(fetchSeq(respond('no', HTML, { status: 404 })), { clean }))
      ).rejects.toThrow('HTTP 404')
      await expect(
        readUrlContent(
          URL_,
          options(
            fetchSeq(respond('no', HTML, { status: 403 }), respond('no', HTML, { status: 403 })),
            { clean }
          )
        )
      ).rejects.toThrow('HTTP 403')
      expect(clean).not.toHaveBeenCalled()
    })
  })

  describe('渲染出的网页', () => {
    // 渲染那份不到 300 字会带「几乎没字」的 note：渲染赢的用例都给够 300 字
    const FETCHED = page(500, 'a')
    const RENDERED = page(1000, 'b')

    it('UF-C16 两份都清理：先请求到的、再渲染的；渲染的那份赢，带 note', async () => {
      const clean = vi.fn<UrlCleaner>(async (html) => ({
        html: html === RENDERED ? CLEANED_R : CLEANED_F
      }))
      const { convert, bodies } = convertBy({
        [CLEANED_F]: 'a'.repeat(300),
        [CLEANED_R]: 'b'.repeat(400)
      })
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(FETCHED, HTML)), {
          clean,
          convert,
          render: async () => ({ html: RENDERED })
        })
      )
      expect(clean).toHaveBeenCalledTimes(2)
      expect(clean.mock.calls[0][0]).toBe(FETCHED)
      expect(clean.mock.calls[1][0]).toBe(RENDERED)
      expect(bodies).toEqual([CLEANED_F, CLEANED_R])
      expect(textOf(result)).toBe(`${HEAD}${CLEAN_NOTE}${'b'.repeat(400)}`)
    })

    it('UF-C17 渲染的那份赢、它没清理（clean 回 null）：不带 note', async () => {
      const clean = vi.fn<UrlCleaner>(async (html) =>
        html === RENDERED ? null : { html: CLEANED_F }
      )
      const { convert } = convertBy({
        [CLEANED_F]: 'a'.repeat(300),
        [RENDERED]: 'b'.repeat(400)
      })
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(FETCHED, HTML)), {
          clean,
          convert,
          render: async () => ({ html: RENDERED })
        })
      )
      expect(textOf(result)).toBe(`${HEAD}${'b'.repeat(400)}`)
    })

    it('UF-C18 请求到的那份赢（渲染的不多）、它清理过：带 note', async () => {
      const clean = vi.fn<UrlCleaner>(async (html) => ({
        html: html === RENDERED ? CLEANED_R : CLEANED_F
      }))
      const { convert } = convertBy({
        [CLEANED_F]: 'a'.repeat(20),
        [CLEANED_R]: 'b'.repeat(20)
      })
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(FETCHED, HTML)), {
          clean,
          convert,
          render: async () => ({ html: RENDERED })
        })
      )
      expect(textOf(result)).toBe(`${HEAD}${CLEAN_NOTE}${'a'.repeat(20)}`)
    })

    it('UF-C19 比的是两份清理后的字：渲染原文 1000 字、清理后 150，请求到的清理后 200 → 用请求到的', async () => {
      const clean = vi.fn<UrlCleaner>(async (html) => ({
        html: html === RENDERED ? CLEANED_R : CLEANED_F
      }))
      const { convert, bodies } = convertBy({
        [CLEANED_F]: 'a'.repeat(200),
        [CLEANED_R]: 'b'.repeat(150),
        [RENDERED]: 'b'.repeat(1000)
      })
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(FETCHED, HTML)), {
          clean,
          convert,
          render: async () => ({ html: RENDERED })
        })
      )
      expect(bodies).not.toContain(RENDERED)
      expect(textOf(result)).toBe(`${HEAD}${CLEAN_NOTE}${'a'.repeat(200)}`)
    })

    it('UF-C21 两次 403 + 渲染清理后够 300 字：用渲染的，带清理的 note，没有几乎没字的 note', async () => {
      const clean = cleanTo(CLEANED_R)
      const { convert } = convertBy({ [CLEANED_R]: 'b'.repeat(300) })
      const result = await readUrlContent(
        URL_,
        options(
          fetchSeq(respond('no', HTML, { status: 403 }), respond('no', HTML, { status: 403 })),
          { clean, convert, render: async () => ({ html: RENDERED }) }
        )
      )
      const text = textOf(result)
      expect(text).toBe(`${HEAD}${CLEAN_NOTE}${'b'.repeat(300)}`)
      expect(text).not.toContain(NOTE_START)
      expect(clean).toHaveBeenCalledWith(RENDERED)
    })
  })

  describe('中止', () => {
    it('UF-C24 clean 永远不回，中止 → 恰好是中止错误，转换器没被调', async () => {
      const controller = new AbortController()
      let entered: () => void = () => {}
      const started = new Promise<void>((r) => (entered = r))
      const clean = vi.fn<UrlCleaner>(() => {
        entered()
        return new Promise(() => {})
      })
      const { convert } = spyConvert('# ok')
      const pending = readUrlContent(
        URL_,
        options(fetchSeq(respond(page(500), HTML)), {
          clean,
          convert,
          signal: controller.signal
        })
      )
      await started
      controller.abort()
      await abortedExactly(pending)
      expect(convert).not.toHaveBeenCalled()
    })

    it('UF-C25 中止之后 clean 抛错：中止错误（不当成「清理失败、用原文」）', async () => {
      const controller = new AbortController()
      const clean = vi.fn<UrlCleaner>(async () => {
        controller.abort()
        throw new Error('jsdom blew up')
      })
      const { convert } = spyConvert('# ok')
      await abortedExactly(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(page(500), HTML)), {
            clean,
            convert,
            signal: controller.signal
          })
        )
      )
      expect(convert).not.toHaveBeenCalled()
    })

    it('UF-C26 转换清理过的那份时中止（转出空的）：中止错误，不再转原文', async () => {
      const controller = new AbortController()
      const convert = vi.fn<UrlConverter>(async () => {
        controller.abort()
        return { markdown: '' }
      })
      await abortedExactly(
        readUrlContent(
          URL_,
          options(fetchSeq(respond(page(500), HTML)), {
            clean: cleanTo(CLEANED),
            convert,
            signal: controller.signal
          })
        )
      )
      expect(convert).toHaveBeenCalledTimes(1)
    })
  })

  describe('真清理器 + 真转换器', () => {
    it('UF-C28 导航、页脚去掉，标题和 note 在头里', async () => {
      const html = `<!doctype html><html><head><title>T</title></head><body><nav><a href="/x">GONE-NAV</a></nav><article><h1>KEEP-TITLE</h1><p>${'a'.repeat(900)}</p></article><footer>GONE-FOOT</footer></body></html>`
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(html, HTML)), { clean: cleanMainContent })
      )
      const text = textOf(result)
      expect(text.startsWith(`URL: ${URL_} — T — converted to Markdown\n\n${CLEAN_NOTE}`)).toBe(
        true
      )
      expect(text).toContain('KEEP-TITLE')
      expect(text).not.toContain('GONE-NAV')
      expect(text).not.toContain('GONE-FOOT')
    })

    it('UF-C29 没有可删的页面：结果和不清理时一模一样', async () => {
      const withClean = await readUrlContent(
        URL_,
        options(fetchSeq(respond(page(900), HTML)), { clean: cleanMainContent })
      )
      const without = await readUrlContent(URL_, options(fetchSeq(respond(page(900), HTML))))
      expect(textOf(withClean)).toBe(textOf(without))
    })

    it('UF-C30 全页文字安全网触发：导航文字还在，不带 note', async () => {
      const html = `<!doctype html><html><head><title>T</title></head><body><nav><span>${'n'.repeat(400)}</span></nav><div>short line</div></body></html>`
      const result = await readUrlContent(
        URL_,
        options(fetchSeq(respond(html, HTML)), { clean: cleanMainContent })
      )
      const text = textOf(result)
      expect(text).toContain('n'.repeat(400))
      expect(text).not.toContain(CLEAN_NOTE)
    })
  })
})
