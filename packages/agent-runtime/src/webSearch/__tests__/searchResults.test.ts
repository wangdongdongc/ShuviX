// @vitest-environment jsdom
/**
 * 跨端浏览器搜索结果提取与无 Buffer URL 解包单测（SRM-01..SRM-10）：
 *   - SRM-01：Google 桌面版与移动版 DOM 提取（含祖先回溯与主/备选择器回落）
 *   - SRM-02：Bing 桌面版与移动版 DOM 提取（li.b_algo/h2 a 与 div.b_algo/h3 a）
 *   - SRM-03：DuckDuckGo 桌面版与移动/HTML 版 DOM 提取（article[data-testid="result"] 与 div.result/a.result__a）
 *   - SRM-04：Baidu 桌面版与移动版 DOM 提取（div.result/h3 a 与 div.c-result/a.c-title-link/rl-link-href）
 *   - SRM-05：无 Node Buffer 环境下 unwrapResultUrl（Bing u=a1... 的 base64url、无填充、中文 UTF-8 与非法载荷回退）
 *   - SRM-06：4 家引擎桌面主选择器优先（同页存在桌面与移动节点时不重复/不混入移动回退）
 *   - SRM-07：Google 移动 .BNeawe.vvjwJb + .BNeawe.s3v9rd、祖先 4 层回溯、/url?q= 解包
 *   - SRM-08：Bing 移动 div.b_algo + .b_algoheader a + .b_paractl；DDG div.web-result + a.result__a + .result__snippet（含 /l/?uddg= 解包）
 *   - SRM-09：Baidu 移动 article.c-result + a.c-blocka + .c-gap-top-small、data-log.mu 兜底与 rl-link-href 保留
 *   - SRM-10：Baidu data-log 坏 JSON / 缺 mu / 非法协议容错与空页/非四家域名返回 []
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanResults,
  SEARCH_PAGE_SCRIPT,
  unwrapResultUrl,
  type SearchPageState
} from '../searchResults'

function runSearchScript(html: string, href: string, title = 'Search Results'): SearchPageState {
  document.title = title
  document.body.innerHTML = html
  const loc = { href, hostname: new URL(href).hostname }
  return new Function('document', 'location', `return ${SEARCH_PAGE_SCRIPT}`)(
    document,
    loc
  ) as SearchPageState
}

function encodeBase64Url(input: string, stripPadding = true): string {
  const bytes = new TextEncoder().encode(input)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  const b64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_')
  return stripPadding ? b64.replace(/=+$/, '') : b64
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  document.title = ''
})

describe('SEARCH_PAGE_SCRIPT · 跨端桌面与移动 DOM 提取（SRM-01..04）', () => {
  it('SRM-01 Google：覆盖桌面版（a h3 + .VwiC3b/[data-sncf]/line-clamp）与移动版（a div[role="heading"] + .yXK7lf/.lEBKkf）', () => {
    const desktopHtml = `
      <div class="MjjYud">
        <div data-hveid="1">
          <div class="yuRUbf">
            <a href="https://example.com/desktop-1"><h3>  Desktop   Title 1  </h3></a>
          </div>
          <div class="VwiC3b">Desktop snippet   from VwiC3b</div>
        </div>
      </div>
      <div class="g">
        <div><div><a href="https://example.com/desktop-2"><h3>Desktop Title 2</h3></a></div></div>
        <div style="display:-webkit-box;-webkit-line-clamp:2">Line clamp snippet</div>
      </div>
      <div class="MjjYud">
        <div data-hveid="3">
          <a href="https://example.com/desktop-3"><h3>Desktop Title 3</h3></a>
          <div data-sncf="1">Sncf snippet</div>
        </div>
      </div>
    `
    const desktop = runSearchScript(
      desktopHtml,
      'https://www.google.com/search?q=test',
      'test - Google Search'
    )
    expect(desktop.url).toBe('https://www.google.com/search?q=test')
    expect(desktop.title).toBe('test - Google Search')
    expect(desktop.results).toEqual([
      {
        title: 'Desktop Title 1',
        url: 'https://example.com/desktop-1',
        snippet: 'Desktop snippet from VwiC3b'
      },
      {
        title: 'Desktop Title 2',
        url: 'https://example.com/desktop-2',
        snippet: 'Line clamp snippet'
      },
      {
        title: 'Desktop Title 3',
        url: 'https://example.com/desktop-3',
        snippet: 'Sncf snippet'
      }
    ])

    const mobileHtml = `
      <div class="xpd">
        <a href="https://example.com/mobile-1">
          <div role="heading">Mobile Heading 1</div>
        </a>
        <div class="yXK7lf">Mobile snippet yXK7lf</div>
      </div>
      <div class="MjjYud">
        <a href="https://example.com/mobile-2">
          <div role="heading">Mobile Heading 2</div>
        </a>
        <div class="lEBKkf">Mobile snippet lEBKkf</div>
      </div>
    `
    const mobile = runSearchScript(
      mobileHtml,
      'https://www.google.co.jp/search?q=mobile',
      'mobile - Google'
    )
    expect(mobile.results).toEqual([
      {
        title: 'Mobile Heading 1',
        url: 'https://example.com/mobile-1',
        snippet: 'Mobile snippet yXK7lf'
      },
      {
        title: 'Mobile Heading 2',
        url: 'https://example.com/mobile-2',
        snippet: 'Mobile snippet lEBKkf'
      }
    ])
  })

  it('SRM-02 Bing：覆盖桌面版（li.b_algo + h2 a）与移动版（div.b_algo + h3 a + .b_lineclamp2/.b_lineclamp3）', () => {
    const desktopHtml = `
      <ol id="b_results">
        <li class="b_algo">
          <h2><a href="https://bing-desktop.example/1">Bing Desktop 1</a></h2>
          <div class="b_caption"><p>Caption paragraph snippet</p></div>
        </li>
        <li class="b_algo">
          <h2><a href="https://bing-desktop.example/2">Bing Desktop 2</a></h2>
          <p>Direct p snippet</p>
        </li>
      </ol>
    `
    const desktop = runSearchScript(desktopHtml, 'https://www.bing.com/search?q=bing')
    expect(desktop.results).toEqual([
      {
        title: 'Bing Desktop 1',
        url: 'https://bing-desktop.example/1',
        snippet: 'Caption paragraph snippet'
      },
      {
        title: 'Bing Desktop 2',
        url: 'https://bing-desktop.example/2',
        snippet: 'Direct p snippet'
      }
    ])

    const mobileHtml = `
      <div class="b_algo">
        <h3><a href="https://bing-mobile.example/1">Bing Mobile 1</a></h3>
        <div class="b_lineclamp2">Mobile clamp2 snippet</div>
      </div>
      <div class="b_algo">
        <h3><a href="https://bing-mobile.example/2">Bing Mobile 2</a></h3>
        <div class="b_lineclamp3">Mobile clamp3 snippet</div>
      </div>
    `
    const mobile = runSearchScript(mobileHtml, 'https://m.bing.com/search?q=bing')
    expect(mobile.results).toEqual([
      {
        title: 'Bing Mobile 1',
        url: 'https://bing-mobile.example/1',
        snippet: 'Mobile clamp2 snippet'
      },
      {
        title: 'Bing Mobile 2',
        url: 'https://bing-mobile.example/2',
        snippet: 'Mobile clamp3 snippet'
      }
    ])
  })

  it('SRM-03 DuckDuckGo：覆盖桌面版（article[data-testid="result"]）与移动/HTML 版（div.result + a.result__a + .result__snippet）', () => {
    const desktopHtml = `
      <article data-testid="result">
        <a data-testid="result-title-a" href="https://ddg-desktop.example/1">DDG Desktop 1</a>
        <div data-result="snippet">${'A'.repeat(400)}</div>
      </article>
    `
    const desktop = runSearchScript(desktopHtml, 'https://duckduckgo.com/?q=ddg')
    expect(desktop.results).toEqual([
      {
        title: 'DDG Desktop 1',
        url: 'https://ddg-desktop.example/1',
        snippet: 'A'.repeat(300)
      }
    ])

    const mobileHtml = `
      <div class="result">
        <a class="result__a" href="https://ddg-mobile.example/1">DDG Mobile 1</a>
        <a class="result__snippet">Mobile DDG snippet</a>
      </div>
      <div class="result">
        <a class="result__snippet">Missing title link ignored</a>
      </div>
    `
    const mobile = runSearchScript(mobileHtml, 'https://html.duckduckgo.com/html/?q=ddg')
    expect(mobile.results).toEqual([
      {
        title: 'DDG Mobile 1',
        url: 'https://ddg-mobile.example/1',
        snippet: 'Mobile DDG snippet'
      }
    ])
  })

  it('SRM-04 Baidu：覆盖桌面版（div.result/div.c-container + h3 a）与移动版（div.c-result + a.c-title-link / rl-link-href）', () => {
    const desktopHtml = `
      <div class="result c-container">
        <h3><a href="https://www.baidu.com/link?url=abc1">Baidu Desktop 1</a></h3>
        <div class="c-abstract">Desktop abstract snippet</div>
      </div>
      <div class="c-container">
        <h3><a href="https://www.baidu.com/link?url=abc2">Baidu Desktop 2</a></h3>
        <span class="summary-text-123">Summary text snippet</span>
      </div>
    `
    const desktop = runSearchScript(desktopHtml, 'https://www.baidu.com/s?wd=test')
    expect(desktop.results).toEqual([
      {
        title: 'Baidu Desktop 1',
        url: 'https://www.baidu.com/link?url=abc1',
        snippet: 'Desktop abstract snippet'
      },
      {
        title: 'Baidu Desktop 2',
        url: 'https://www.baidu.com/link?url=abc2',
        snippet: 'Summary text snippet'
      }
    ])

    const mobileHtml = `
      <div class="c-result">
        <a class="c-title-link" href="https://m-baidu.example/1">Baidu Mobile Link</a>
        <div class="c-line-clamp3">Mobile clamp3 text</div>
      </div>
      <div class="c-result" rl-link-href="https://m-baidu.example/rl-fallback">
        <div class="c-title">Baidu Mobile RL Fallback</div>
        <div class="c-line-clamp2">Mobile clamp2 text</div>
      </div>
    `
    const mobile = runSearchScript(mobileHtml, 'https://m.baidu.com/s?word=test')
    expect(mobile.results).toEqual([
      {
        title: 'Baidu Mobile Link',
        url: 'https://m-baidu.example/1',
        snippet: 'Mobile clamp3 text'
      },
      {
        title: 'Baidu Mobile RL Fallback',
        url: 'https://m-baidu.example/rl-fallback',
        snippet: 'Mobile clamp2 text'
      }
    ])
  })
})

describe('unwrapResultUrl · 无 Buffer 环境 base64url 解码（SRM-05）', () => {
  it('SRM-05 在 Buffer 为 undefined 时正确解码 Bing u=a1...（含 -/_、缺 = 填充、中文多字节 UTF-8 与非法 base64 回退）', () => {
    vi.stubGlobal('Buffer', undefined)
    expect(typeof Buffer).toBe('undefined')

    // 1. 含 "-" 与 "_" 且去掉 "=" 填充的 URL（'https://example.com/a?x=>>??' 的 base64 含 + 和 /）
    const urlWithUrlSafeChars = 'https://example.com/path?a=>>??&b=1'
    const encodedSafe = encodeBase64Url(urlWithUrlSafeChars, true)
    expect(encodedSafe).toMatch(/[-_]/)
    expect(encodedSafe.includes('=')).toBe(false)
    expect(unwrapResultUrl(`https://www.bing.com/ck/a?p=1&u=a1${encodedSafe}`)).toBe(
      urlWithUrlSafeChars
    )

    // 2. 缺 "=" 填充的不同余数（len % 4 === 2 与 len % 4 === 3）
    for (const target of ['https://a.io/1', 'https://a.io/12', 'https://a.io/123']) {
      const token = encodeBase64Url(target, true)
      expect(unwrapResultUrl(`https://www.bing.com/ck/a?u=a1${token}`)).toBe(target)
    }

    // 3. 中文多字节 UTF-8
    const chineseUrl = 'https://example.com/搜索/文档?关键词=中文测试&页=2'
    const encodedZh = encodeBase64Url(chineseUrl, true)
    expect(unwrapResultUrl(`https://www.bing.com/ck/a?u=a1${encodedZh}`)).toBe(chineseUrl)

    // 4. 非法 base64（余数为 1 或非法字符）回退原 URL
    const badBase64Raw = 'https://www.bing.com/ck/a?u=a1!!!not-valid-base64!!!'
    expect(unwrapResultUrl(badBase64Raw)).toBe(badBase64Raw)

    // 5. 解出来不是 http(s)（例如 javascript:）也回退原 URL
    const jsToken = encodeBase64Url('javascript:alert(1)', true)
    const jsRaw = `https://www.bing.com/ck/a?u=a1${jsToken}`
    expect(unwrapResultUrl(jsRaw)).toBe(jsRaw)
  })
})

describe('SEARCH_PAGE_SCRIPT · 移动版补强与边界容错（SRM-06..SRM-10）', () => {
  it('SRM-06 4 家引擎桌面主选择器优先：同页并存桌面与移动节点时仅采纳桌面主选择器不重复', () => {
    // 1. Google: a h3 存在时不扫 a div[role="heading"] / a .BNeawe.vvjwJb
    const googleMixed = `
      <div class="g">
        <a href="https://g.example/desktop"><h3>Google Desktop Only</h3></a>
        <div class="VwiC3b">Desktop snippet</div>
      </div>
      <div class="xpd">
        <a href="https://g.example/mobile-heading"><div role="heading">Mobile Heading</div></a>
        <div class="yXK7lf">Mobile snippet</div>
      </div>
      <div class="xpd">
        <a href="https://g.example/mobile-bneawe"><div class="BNeawe vvjwJb">Mobile BNeawe</div></a>
        <div class="BNeawe s3v9rd">Mobile s3v9rd</div>
      </div>
    `
    expect(runSearchScript(googleMixed, 'https://www.google.com/search?q=mix').results).toEqual([
      { title: 'Google Desktop Only', url: 'https://g.example/desktop', snippet: 'Desktop snippet' }
    ])

    // 2. Bing: li.b_algo 存在时不扫 div.b_algo
    const bingMixed = `
      <li class="b_algo">
        <h2><a href="https://b.example/desktop">Bing Desktop Only</a></h2>
        <div class="b_caption"><p>Desktop p</p></div>
      </li>
      <div class="b_algo">
        <div class="b_algoheader"><a href="https://b.example/mobile">Bing Mobile</a></div>
        <div class="b_paractl">Mobile paractl</div>
      </div>
    `
    expect(runSearchScript(bingMixed, 'https://www.bing.com/search?q=mix').results).toEqual([
      { title: 'Bing Desktop Only', url: 'https://b.example/desktop', snippet: 'Desktop p' }
    ])

    // 3. DuckDuckGo: article[data-testid="result"] 存在时不扫 div.web-result / div.result
    const ddgMixed = `
      <article data-testid="result">
        <a data-testid="result-title-a" href="https://d.example/desktop">DDG Desktop Only</a>
        <div data-result="snippet">Desktop ddg</div>
      </article>
      <div class="web-result">
        <a class="result__a" href="https://d.example/mobile">DDG Mobile</a>
        <div class="result__snippet">Mobile ddg</div>
      </div>
    `
    expect(runSearchScript(ddgMixed, 'https://duckduckgo.com/?q=mix').results).toEqual([
      { title: 'DDG Desktop Only', url: 'https://d.example/desktop', snippet: 'Desktop ddg' }
    ])

    // 4. Baidu: div.result / div.c-container 存在时不扫 article.c-result / div.c-result
    const baiduMixed = `
      <div class="result">
        <h3><a href="https://www.baidu.com/link?url=desk">Baidu Desktop Only</a></h3>
        <div class="c-abstract">Desktop baidu</div>
      </div>
      <article class="c-result">
        <a class="c-blocka" href="https://baidu-mobile.example/1">Baidu Mobile</a>
        <div class="c-gap-top-small">Mobile baidu</div>
      </article>
    `
    expect(runSearchScript(baiduMixed, 'https://www.baidu.com/s?wd=mix').results).toEqual([
      {
        title: 'Baidu Desktop Only',
        url: 'https://www.baidu.com/link?url=desk',
        snippet: 'Desktop baidu'
      }
    ])
  })

  it('SRM-07 Google 移动 .BNeawe.vvjwJb + .BNeawe.s3v9rd、祖先 4 层回溯、/url?q= 解包', () => {
    const mobileHtml = `
      <div class="card-within-4-levels">
        <div class="lvl-1">
          <div class="lvl-2">
            <div class="lvl-3">
              <div class="lvl-4">
                <a href="https://www.google.com/url?q=https%3A%2F%2Ftarget.example%2Fmobile-guide&sa=U">
                  <div class="BNeawe vvjwJb">Google Lite Title</div>
                </a>
              </div>
            </div>
          </div>
        </div>
        <div class="BNeawe s3v9rd">Snippet located 4 ancestor levels up</div>
      </div>
      <div class="card-too-deep">
        <div><div><div><div><div>
          <a href="https://www.google.com/url?q=https%3A%2F%2Ftarget.example%2Ftoo-deep">
            <div class="BNeawe vvjwJb">Too Deep Title</div>
          </a>
        </div></div></div></div></div>
        <div class="BNeawe s3v9rd">Beyond 4 levels</div>
      </div>
    `
    const page = runSearchScript(mobileHtml, 'https://www.google.com/search?q=lite')
    expect(page.results).toEqual([
      {
        title: 'Google Lite Title',
        url: 'https://www.google.com/url?q=https%3A%2F%2Ftarget.example%2Fmobile-guide&sa=U',
        snippet: 'Snippet located 4 ancestor levels up'
      },
      {
        title: 'Too Deep Title',
        url: 'https://www.google.com/url?q=https%3A%2F%2Ftarget.example%2Ftoo-deep',
        snippet: ''
      }
    ])

    const cleaned = cleanResults(page.results, 10)
    expect(cleaned).toEqual([
      {
        title: 'Google Lite Title',
        url: 'https://target.example/mobile-guide',
        snippet: 'Snippet located 4 ancestor levels up'
      },
      {
        title: 'Too Deep Title',
        url: 'https://target.example/too-deep',
        snippet: ''
      }
    ])
  })

  it('SRM-08 Bing 移动 div.b_algo + .b_algoheader a + .b_paractl；DDG div.web-result + a.result__a + .result__snippet（含 /l/?uddg= 解包）', () => {
    const bingMobile = `
      <div class="b_algo">
        <div class="b_algoheader">
          <a href="https://bing-m.example/header-link">Bing Header Link</a>
        </div>
        <div class="b_paractl">Bing mobile paractl snippet</div>
      </div>
    `
    expect(runSearchScript(bingMobile, 'https://m.bing.com/search?q=test').results).toEqual([
      {
        title: 'Bing Header Link',
        url: 'https://bing-m.example/header-link',
        snippet: 'Bing mobile paractl snippet'
      }
    ])

    const ddgWebResult = `
      <div class="web-result">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fddg-target&rut=1">
          DDG Web Result Title
        </a>
        <div class="result__snippet">DDG web-result snippet</div>
      </div>
    `
    const ddgPage = runSearchScript(ddgWebResult, 'https://html.duckduckgo.com/html/?q=test')
    expect(ddgPage.results).toEqual([
      {
        title: 'DDG Web Result Title',
        url: 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fddg-target&rut=1',
        snippet: 'DDG web-result snippet'
      }
    ])
    expect(cleanResults(ddgPage.results, 10)).toEqual([
      {
        title: 'DDG Web Result Title',
        url: 'https://docs.example/ddg-target',
        snippet: 'DDG web-result snippet'
      }
    ])
  })

  it('SRM-09 Baidu 移动 article.c-result + a.c-blocka + .c-gap-top-small、data-log.mu 兜底与 rl-link-href 保留', () => {
    const baiduMobile = `
      <article class="c-result" data-log='{"mu":"https://target.example/no-href"}'>
        <a class="c-blocka">No Href Attr</a>
        <div class="c-gap-top-small">Snippet 1</div>
      </article>
      <article class="c-result" data-log='{"mu":"https://target.example/empty-href"}'>
        <a class="c-blocka" href="">Empty Href Attr</a>
        <div class="c-gap-top-small">Snippet 2</div>
      </article>
      <article class="c-result" data-log='{"mu":"https://target.example/js-href"}'>
        <a class="c-blocka" href="javascript:void(0)">JS Href Attr</a>
        <div class="c-gap-top-small">Snippet 3</div>
      </article>
      <article class="c-result" data-log='{"mu":"https://target.example/wrapped-m-baidu"}'>
        <a class="c-blocka" href="https://m.baidu.com/from=844b/s?word=test">Wrapped Mobile Baidu</a>
        <div class="c-gap-top-small">Snippet 4</div>
      </article>
      <article class="c-result" rl-link-href="https://rl-kept.example/article" data-log='{"mu":"https://should-not-override.example/1"}'>
        <a class="c-blocka">RL Kept External</a>
        <div class="c-gap-top-small">Snippet 5</div>
      </article>
      <article class="c-result" rl-link-href="https://m.baidu.com/tc?url=kept" data-log='{"mu":"https://should-not-override.example/2"}'>
        <a class="c-blocka">RL Kept Mobile Baidu</a>
        <div class="c-gap-top-small">Snippet 6</div>
      </article>
    `
    const page = runSearchScript(baiduMobile, 'https://m.baidu.com/s?word=test')
    expect(page.results).toEqual([
      { title: 'No Href Attr', url: 'https://target.example/no-href', snippet: 'Snippet 1' },
      { title: 'Empty Href Attr', url: 'https://target.example/empty-href', snippet: 'Snippet 2' },
      { title: 'JS Href Attr', url: 'https://target.example/js-href', snippet: 'Snippet 3' },
      {
        title: 'Wrapped Mobile Baidu',
        url: 'https://target.example/wrapped-m-baidu',
        snippet: 'Snippet 4'
      },
      {
        title: 'RL Kept External',
        url: 'https://rl-kept.example/article',
        snippet: 'Snippet 5'
      },
      {
        title: 'RL Kept Mobile Baidu',
        url: 'https://m.baidu.com/tc?url=kept',
        snippet: 'Snippet 6'
      }
    ])
  })

  it('SRM-10 Baidu data-log 坏 JSON / 缺 mu / 非法 mu 协议容错与空页/非四家域名返回 []', () => {
    const malformedBaidu = `
      <article class="c-result" data-log="{not-valid-json">
        <a class="c-blocka">Malformed JSON</a>
      </article>
      <article class="c-result" data-log='{"other":123}'>
        <a class="c-blocka">Missing Mu</a>
      </article>
      <article class="c-result" data-log='{"mu":"javascript:alert(1)"}'>
        <a class="c-blocka">JS Mu Rejected</a>
      </article>
      <article class="c-result" data-log='{"mu":"ftp://files.example/a"}'>
        <a class="c-blocka">FTP Mu Rejected</a>
      </article>
      <article class="c-result" data-log='{"mu":"javascript:evil()"}'>
        <a class="c-blocka" href="https://m.baidu.com/wrapper">Keep Wrapper When Mu Invalid</a>
      </article>
    `
    const page = runSearchScript(malformedBaidu, 'https://m.baidu.com/s?word=bad')
    expect(page.results).toEqual([
      {
        title: 'Keep Wrapper When Mu Invalid',
        url: 'https://m.baidu.com/wrapper',
        snippet: ''
      }
    ])

    // 空页返回 []
    expect(runSearchScript('', 'https://www.google.com/search?q=empty').results).toEqual([])
    expect(runSearchScript('', 'https://m.baidu.com/s?word=empty').results).toEqual([])

    // 非四家搜索引擎域名返回 []
    const unknownDomainHtml = `
      <div class="g"><a href="https://example.com/1"><h3>Should Ignore</h3></a></div>
    `
    expect(
      runSearchScript(unknownDomainHtml, 'https://search.example.org/?q=test').results
    ).toEqual([])
  })
})
