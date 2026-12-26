/**
 * 内置浏览器（`mcp:browser` 能力服务器）e2e 的共用夹具 —— 两样东西：
 *
 *  1. **夹具网站**：spec 进程里起一台 `127.0.0.1:0` 的 HTTP 服务，记下每一个请求。内置浏览器
 *     打开的就是它 —— 「点击真的发生了」「被拒的地址一次都没请求过」都按服务器这一侧的记录断，
 *     不信工具自己的回报。同一个端口在 IPv6 回环 `::1` 上也听一份，于是 `http://localhost:<port>`
 *     （`localhostUrl`）是同一台服务器的**另一个站点** —— 要一次跨站导航（新渲染进程）时用它。
 *     平常只用 http。证书不受信的 https 不再弹原生框（2026-10-16 起是页面区的整页警告，见 browserViewService
 *     的证书处理），要它的用例用 `startSelfSignedHttpsServer`（现场用 openssl 签一张 127.0.0.1 的自签名证书，
 *     没有 openssl 的机器上跳过）。
 *  2. **脚本化运行**：把一串 `mcp__browser__*` 调用排进假提供商（每个元素一轮 LLM 调用），
 *     经 IPC 发一条 prompt，等 `agent_end`，按 toolCallId 取回每个调用落盘的结果（会话视图里的工具块，P3-08）。
 *     元素 id（uid）要从上一步快照的结果里读，所以「打开 → 快照 → 点击」是三次运行，不是一次。
 *
 * 两条会让 spec 挂死的坑，写在这里免得再踩：
 *   - 永远别 `click` 一个 file input —— 那会弹原生文件选择框；上传走 `upload_file`；
 *   - 浏览器窗口不必打开：tab 不上墙时住在停放窗口里、一直可见、按 1280x800 排版，点击与截图照常
 *     （旧的「右侧面板要开着」已不成立 —— tab 永远不会被 setVisible(false)，见 browserViewService）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { connect, listTargets, until, type CdpClient } from './cdp'
import type { FakeProvider, FakeTurn } from './fakeProvider'
import type { EventRecorder, RecordedEvent } from './seed'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { syncProbe, toolResultsIn } from './sync'

/** 内置浏览器 server 的全部工具（桌面端能力全开，一个不少） */
export const BROWSER_TOOL_NAMES = [
  'list_tabs',
  'open_tab',
  'close_tab',
  'navigate',
  'snapshot',
  'read_page',
  'screenshot',
  'click',
  'fill',
  'type',
  'press_key',
  'hover',
  'upload_file',
  'scroll',
  'wait_for',
  'evaluate',
  'network',
  'console',
  'pdf',
  'cdp',
  'events',
  'cdp_recipes'
] as const

/** `mcp__browser__<tool>` —— 客户端给内置 server 的工具加的前缀 */
export const browserTool = (tool: string): string => `mcp__browser__${tool}`

// ─── 夹具网站 ───────────────────────────────────────────────────────────

/** 一次记下的请求（path 含 query） */
export interface FixtureRequest {
  method: string
  path: string
  /** 请求带着的 Cookie 头（没有为空串）—— 「删掉了的 cookie 没再被发回来」按它断 */
  cookie: string
}

export interface FixtureServer {
  /** `http://127.0.0.1:<port>` */
  origin: string
  url(path: string): string
  /** `http://localhost:<port>`：同一台服务器，但对浏览器是另一个站点（跨站导航用） */
  localhostOrigin: string
  localhostUrl(path: string): string
  /** 全部请求（按到达顺序） */
  requests(): FixtureRequest[]
  /** path 以 prefix 开头的请求次数 */
  hits(prefix: string): number
  close(): Promise<void>
}

/** 表单页的 cookie 名 —— 设置页「已保存站点」列的就是写过 cookie 的 host */
export const FIXTURE_COOKIE = 'e2e_visit'

const page = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`

/**
 * - `/form.html`：写一个持久 cookie；一个名为 Name 的输入框；Submit **同步**把 `hello <name>` 写进
 *   `#out` 再发 `fetch('/submit?name=…')`（服务器那一侧的 `/submit` 记录证明点击真的发生了）；
 *   一个名为 Attachment 的文件输入框（只许 upload_file，不许 click）。
 * - `/counter.html`：Add 往列表里追加 `item N`；前面垫六行静态文字，好让一次追加的变化量
 *   远低于快照差异的 50% 上限（超过就回全量，差异用例会假红）。
 * - `/ask-me.html`、`/deny.html`：url 策略用例的目标页，内容无关紧要。
 *
 * 「别打扰用户」（browser-no-disturb）的几页 —— 它们会去碰原生文件框 / 打印框 / 下拉菜单，所以每一页
 * 都自带保险，产品的防护万一失效也只会让用例变红，不会在开发者的屏幕上弹东西：
 * - `/upload.html`：单选 `#f`（Attachment）、多选 `#fm`（Attachments）两个文件输入框，各自的 click /
 *   change 计数（`__clicks` / `__changes`）；按钮 Attach later 在 1.5 秒后**由页面自己**点 `#f`
 *   （模拟点击之后异步打开文件框的页面）。只许在 spec 已经装好 `interceptFileChoosers` 之后点。
 * - `/print.html` 与它的 iframe `/print-child.html`：解析期就调 `window.print()` —— 但先检查 print 还是
 *   不是原生的（`Function.prototype.toString` 里有 `[native code]`）：是原生的就只把标题改成
 *   NATIVE-PRINT、**不调**，不是才调并记 `__printed`；子页面把自己看到的结论写到父页面的 `__child`。
 * - `/opener.html` → target=_blank 链接 → `/autoprint.html`：弹出页同样先查 print 是不是原生的，
 *   把结论报给服务器（`/report?native=<bool>`），只有不是原生的才调。
 * - `/select.html`：单选 `#s`（Fruit）、多选 `#m`（Colors）、输入框 `#after`、open shadow root 里的单选
 *   `#ss`、srcdoc iframe 里的单选 `#is`；捕获阶段的 keydown 记录器 `__keys`（iframe 里的键记作
 *   `frame:<key>`）。
 * - `/report`：像 `/submit` 一样回 200，只为留下请求记录（任何方法：sendBeacon 发的是 POST）。
 *
 * 「页面自己关掉自己」（browser-self-close）的两页：
 * - `/closer.html`（标题 E2E Closer）：`?tag=` 只为让地址各不相同（DevTools 的 target 列表按它认页面）；
 *   加载后先报一声 `/report?loaded=<tag>`（证明文档已提交、脚本跑过了）；`window.__closeIn(ms)`
 *   过 ms 毫秒由页面自己调 `window.close()`；带 `?after=<ms>` 时加载完就自己 `__closeIn(after)`；
 *   按钮 Close now **同步** `sendBeacon('/report?now=<tag>')` 再 `window.close()`（OAuth「授权」按钮
 *   的形状：点完当场关掉）。
 * - `/oauth.html`：一个 target=_blank 的 Sign in 链接，指向加载后 800ms 自己关掉的 `/closer.html`
 *   （登录弹出页）。
 *
 * 浏览器窗口的外壳（browser-chrome-shell）：
 * - `/popper.html`：一个 target=_blank 的 Open popup 链接，指向一个什么也不做的页面
 *   （`/ask-me.html?from=popper`）—— 看弹出页开在前台还是后台、记在谁名下，页面本身不能再弹东西。
 */
const PAGES: Record<string, () => { headers?: Record<string, string>; html: string }> = {
  '/form.html': () => ({
    headers: { 'Set-Cookie': `${FIXTURE_COOKIE}=1; Path=/; Max-Age=86400` },
    html: page(
      'E2E Form',
      [
        '<h1>E2E Form Heading</h1>',
        '<p>A small form for the browser e2e.</p>',
        '<input id="name" type="text" aria-label="Name">',
        '<button id="submit" type="button" onclick="(function () {',
        "  var v = document.getElementById('name').value;",
        "  document.getElementById('out').textContent = 'hello ' + v;",
        "  fetch('/submit?name=' + encodeURIComponent(v));",
        '})()">Submit</button>',
        '<input id="f" type="file" aria-label="Attachment">',
        '<div id="out"></div>'
      ].join('\n')
    )
  }),
  '/counter.html': () => ({
    html: page(
      'E2E Counter',
      [
        '<h1>Counter</h1>',
        '<p>Static line one.</p>',
        '<p>Static line two.</p>',
        '<p>Static line three.</p>',
        '<p>Static line four.</p>',
        '<p>Static line five.</p>',
        '<p>Static line six.</p>',
        '<button type="button" onclick="(function () {',
        "  var ul = document.getElementById('list');",
        "  var li = document.createElement('li');",
        "  li.textContent = 'item ' + (ul.children.length + 1);",
        '  ul.appendChild(li);',
        '})()">Add</button>',
        '<ul id="list"></ul>'
      ].join('\n')
    )
  }),
  '/ask-me.html': () => ({ html: page('Ask me', '<h1>Ask me page</h1>') }),
  '/deny.html': () => ({ html: page('Deny', '<h1>Deny page</h1>') }),
  '/upload.html': () => ({
    html: page(
      'E2E Upload',
      [
        '<h1>Upload</h1>',
        '<input id="f" type="file" aria-label="Attachment">',
        '<input id="fm" type="file" multiple aria-label="Attachments">',
        '<button id="later" type="button">Attach later</button>',
        '<script>',
        '  window.__clicks = 0;',
        '  window.__changes = 0;',
        "  document.querySelectorAll('input[type=file]').forEach(function (el) {",
        "    el.addEventListener('click', function () { window.__clicks++; });",
        "    el.addEventListener('change', function () { window.__changes++; });",
        '  });',
        "  document.getElementById('later').addEventListener('click', function () {",
        "    setTimeout(function () { document.getElementById('f').click(); }, 1500);",
        '  });',
        '</script>'
      ].join('\n')
    )
  }),
  '/print.html': () => ({
    html: page(
      'E2E Print',
      [
        '<h1>Print on load</h1>',
        '<script>',
        '  (function () {',
        "    var native = Function.prototype.toString.call(window.print).indexOf('[native code]') >= 0;",
        '    window.__native = native;',
        "    if (native) { document.title = 'NATIVE-PRINT'; return; }",
        '    window.print();',
        '    window.__printed = true;',
        '  })();',
        '</script>',
        '<iframe id="child" src="/print-child.html"></iframe>'
      ].join('\n')
    )
  }),
  '/print-child.html': () => ({
    html: page(
      'E2E Print Child',
      [
        '<p>child</p>',
        '<script>',
        '  (function () {',
        "    var native = Function.prototype.toString.call(window.print).indexOf('[native code]') >= 0;",
        "    parent.__child = native ? 'native' : 'override';",
        '    if (!native) window.print();',
        '  })();',
        '</script>'
      ].join('\n')
    )
  }),
  '/opener.html': () => ({
    html: page(
      'E2E Opener',
      '<h1>Opener</h1>\n<a id="pop" href="/autoprint.html" target="_blank">Open print version</a>'
    )
  }),
  '/autoprint.html': () => ({
    html: page(
      'E2E Autoprint',
      [
        '<h1>Print version</h1>',
        '<script>',
        '  (function () {',
        "    var native = Function.prototype.toString.call(window.print).indexOf('[native code]') >= 0;",
        "    fetch('/report?native=' + native);",
        '    if (!native) window.print();',
        '  })();',
        '</script>'
      ].join('\n')
    )
  }),
  '/select.html': () => ({
    html: page(
      'E2E Select',
      [
        '<h1>Select</h1>',
        '<select id="s" aria-label="Fruit"><option value="a">Apple</option><option value="b">Banana</option></select>',
        '<select id="m" multiple aria-label="Colors"><option value="r">Red</option><option value="g">Green</option></select>',
        '<input id="after" type="text" aria-label="After">',
        '<div id="host"></div>',
        "<iframe id=\"fr\" srcdoc=\"<select id='is' aria-label='Inner'><option value='x'>X</option><option value='y'>Y</option></select>",
        "<script>addEventListener('keydown', function (e) { parent.__keys.push('frame:' + e.key) }, true)</script>\"></iframe>",
        '<script>',
        '  window.__keys = [];',
        "  addEventListener('keydown', function (e) { window.__keys.push(e.key) }, true);",
        "  var root = document.getElementById('host').attachShadow({ mode: 'open' });",
        '  root.innerHTML = \'<select id="ss" aria-label="Shadow"><option value="p">P</option><option value="q">Q</option></select>\';',
        '</script>'
      ].join('\n')
    )
  }),
  '/closer.html': () => ({
    html: page(
      'E2E Closer',
      [
        '<h1>Closer</h1>',
        '<p>A page that closes itself.</p>',
        '<button id="now" type="button">Close now</button>',
        '<script>',
        '  (function () {',
        '    var q = new URLSearchParams(location.search);',
        "    var tag = q.get('tag') || '';",
        '    window.__closeIn = function (ms) {',
        '      setTimeout(function () { window.close(); }, ms);',
        '      return true;',
        '    };',
        "    document.getElementById('now').addEventListener('click', function () {",
        "      navigator.sendBeacon('/report?now=' + encodeURIComponent(tag));",
        '      window.close();',
        '    });',
        "    addEventListener('load', function () {",
        "      fetch('/report?loaded=' + encodeURIComponent(tag));",
        "      var after = q.get('after');",
        '      if (after !== null) window.__closeIn(Number(after));',
        '    });',
        '  })();',
        '</script>'
      ].join('\n')
    )
  }),
  '/popper.html': () => ({
    html: page(
      'E2E Popper',
      '<h1>Popper</h1>\n<a id="pop" href="/ask-me.html?from=popper" target="_blank">Open popup</a>'
    )
  }),
  '/oauth.html': () => ({
    html: page(
      'E2E OAuth',
      '<h1>OAuth</h1>\n<a id="signin" href="/closer.html?after=800&amp;tag=popup" target="_blank">Sign in</a>'
    )
  })
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const log: FixtureRequest[] = []
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const path = req.url ?? '/'
    log.push({ method: req.method ?? 'GET', path, cookie: req.headers.cookie ?? '' })
    const pathname = path.split('?')[0]
    if (pathname === '/submit' || pathname === '/report') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
      return
    }
    const def = PAGES[pathname]
    if (!def) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('not found')
      return
    }
    const { headers, html } = def()
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers })
    res.end(html)
  }
  const server: Server = createServer(handle)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  // `localhost` 在 macOS 上先解析成 ::1：同一个端口在 IPv6 回环上也听一份。听不上（没有 IPv6、
  // 端口被占）就算了 —— Chromium 连 ::1 被拒后会回落到 127.0.0.1，只是慢一点
  const server6: Server = createServer(handle)
  const listening6 = await new Promise<boolean>((resolve) => {
    server6.once('error', () => resolve(false))
    server6.listen(port, '::1', () => resolve(true))
  })
  const origin = `http://127.0.0.1:${port}`
  const localhostOrigin = `http://localhost:${port}`
  const closeOne = (srv: Server): Promise<void> =>
    new Promise<void>((resolve) => {
      srv.closeAllConnections()
      srv.close(() => resolve())
    })
  return {
    origin,
    url: (path) => `${origin}${path}`,
    localhostOrigin,
    localhostUrl: (path) => `${localhostOrigin}${path}`,
    requests: () => [...log],
    hits: (prefix) => log.filter((r) => r.path.startsWith(prefix)).length,
    close: async () => {
      await Promise.all([closeOne(server), ...(listening6 ? [closeOne(server6)] : [])])
    }
  }
}

// ─── 自签名 https 夹具（证书警告页） ─────────────────────────────────────

/** 这台机器上有 openssl（没有的话证书警告的用例跳过） */
export function opensslAvailable(): boolean {
  const r = spawnSync('openssl', ['version'], { encoding: 'utf8' })
  return r.status === 0
}

export interface HttpsFixtureServer {
  /** `https://127.0.0.1:<port>` */
  origin: string
  port: number
  url(path: string): string
  /** 真的到了 HTTP 层的请求（TLS 握手因证书不受信被浏览器放弃的那种，一条都不会有） */
  requests(): FixtureRequest[]
  hits(prefix: string): number
  close(): Promise<void>
}

/**
 * 现场签一张只给 127.0.0.1 用的自签名证书（`openssl req -x509 … -subj /CN=127.0.0.1
 * -addext subjectAltName=IP:127.0.0.1 -days 2`，临时目录里、关掉时删），用它起一台 `127.0.0.1:0` 的
 * https 服务，记下每一个到了 HTTP 层的请求。任何路径都回一页标题 `E2E TLS <path>` 的小页面。
 * 证书只是 CN/SAN 对得上、没有可信的签发者 —— Chromium 报 ERR_CERT_AUTHORITY_INVALID。
 */
export async function startSelfSignedHttpsServer(): Promise<HttpsFixtureServer> {
  const dir = mkdtempSync(join(tmpdir(), 'shuvix-e2e-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  const gen = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-days',
      '2',
      '-keyout',
      keyPath,
      '-out',
      certPath
    ],
    { encoding: 'utf8' }
  )
  if (gen.status !== 0) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`openssl could not make a self-signed certificate: ${gen.stderr}`)
  }
  const key = readFileSync(keyPath)
  const cert = readFileSync(certPath)
  rmSync(dir, { recursive: true, force: true })

  const log: FixtureRequest[] = []
  const server = createHttpsServer({ key, cert }, (req, res) => {
    const path = req.url ?? '/'
    log.push({ method: req.method ?? 'GET', path, cookie: req.headers.cookie ?? '' })
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(page(`E2E TLS ${path.split('?')[0]}`, `<h1>TLS ${path}</h1>`))
  })
  // 握手失败（浏览器拒绝了证书）在服务器这一侧是 tlsClientError：吞掉，别让它变成未处理的错误
  server.on('tlsClientError', () => undefined)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const origin = `https://127.0.0.1:${port}`
  return {
    origin,
    port,
    url: (path) => `${origin}${path}`,
    requests: () => [...log],
    hits: (prefix) => log.filter((r) => r.path.startsWith(prefix)).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

/**
 * 直接连上内置浏览器里某个 tab 的页面 target（DevTools 那条路，不经 agent 的工具）—— 读 tab 自己的
 * 视口（innerWidth）这类 agent 工具之外的事实。按页面地址认 tab；找不到回 null（配合 `until`）。
 * 调用方用完自己 close()。导航之后 target 可能换人，按新地址重连。
 */
export async function connectTabPage(
  port: number,
  match: (url: string) => boolean
): Promise<CdpClient | null> {
  const target = (await listTargets(port)).find((t) => t.type === 'page' && match(t.url))
  return target ? connect(target.webSocketDebuggerUrl) : null
}

/**
 * 让某个 tab 里的 `/closer.html` **自己**关掉自己：经 DevTools 调页面自己的 `window.__closeIn(delayMs)`，
 * 关的动作是页面自己的代码（`window.close()`），不是 DevTools 的 `Target.closeTarget`、也不是产品的
 * closeTab。延时让 eval 的回包先回来，再关掉这条 DevTools 连接。页面脚本还没跑到（刚导航过去）时
 * 一直重试到它就绪。
 */
export async function pageClosesItself(
  port: number,
  match: (url: string) => boolean,
  delayMs = 50
): Promise<void> {
  await until(async () => {
    const page = await connectTabPage(port, match)
    if (!page) return null
    try {
      return await page.eval<boolean>(
        `typeof window.__closeIn === 'function' && window.__closeIn(${delayMs})`
      )
    } finally {
      page.close()
    }
  }, 'tab page armed to close itself (window.__closeIn)')
}

/**
 * 等 DevTools 的 target 列表里不再有匹配的页面 —— 「页面真的关了」的前提条件。每个用例先等它、再断
 * 产品，把「Electron 没关它」与「产品没注意到」分开。调用方要先确认那个页面确实出现过（已经连上过它，
 * 或服务器收到过它加载后的报告），否则「没有」可能只是「还没有」。
 */
export async function waitTabPageGone(
  port: number,
  match: (url: string) => boolean,
  timeoutMs = 15_000
): Promise<void> {
  await until(
    async () => !(await listTargets(port)).some((t) => t.type === 'page' && match(t.url)),
    'tab page target gone (the page closed itself)',
    timeoutMs
  )
}

/** 一个此刻没有任何进程在听的本机端口（开了马上关）—— 连接被拒的导航用 */
export async function closedPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as AddressInfo).port
  await new Promise<void>((resolve) => srv.close(() => resolve()))
  return port
}

export interface FileChooserNet {
  /** 这条会话收到过的 Page.fileChooserOpened 的 mode，按顺序 */
  opened(): string[]
  close(): void
}

/**
 * **保险**：在某个 tab 的页面 target 上另开一条 DevTools 会话，打开它自己的文件框拦截
 * （`Page.setInterceptFileChooserDialog`），一直开到 close。
 *
 * spec 要让页面打开文件框（点文件输入框）时先装上它：产品的防护万一失效，原生文件框也不会弹到开发者
 * 的屏幕上 —— 用例只会因为少了提示 / 少了日志而变红。两条会话都拦截时**两边都收到**
 * `Page.fileChooserOpened`、产品的判断照常，而只剩这一条拦截时文件框同样不弹（2026-09-23 用
 * Electron 39 的草稿探针实测过）。`opened()` 同时是「文件框真的打开了」的旁证，不依赖产品的回报。
 * 按页面地址认 tab；找不到或拦截没开成就抛错 —— 调用方此时绝不能去点文件输入框。
 */
export async function interceptFileChoosers(
  port: number,
  match: (url: string) => boolean
): Promise<FileChooserNet> {
  const target = await until(
    async () => (await listTargets(port)).find((t) => t.type === 'page' && match(t.url)),
    'tab page target for the file chooser safety net'
  )
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error(`file chooser net: connect failed ${target.url}`))
  })
  const modes: string[] = []
  const pending = new Map<number, (msg: { error?: unknown }) => void>()
  let nextId = 0
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data)) as {
      id?: number
      method?: string
      params?: { mode?: string }
      error?: unknown
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg)
      pending.delete(msg.id)
    } else if (msg.method === 'Page.fileChooserOpened') {
      modes.push(String(msg.params?.mode))
    }
  }
  const send = (method: string, params: Record<string, unknown> = {}): Promise<void> =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, (msg) =>
        msg.error ? reject(new Error(`${method}: ${JSON.stringify(msg.error)}`)) : resolve()
      )
      ws.send(JSON.stringify({ id, method, params }))
    })
  try {
    await send('Page.enable')
    await send('Page.setInterceptFileChooserDialog', { enabled: true })
  } catch (err) {
    ws.close()
    throw err
  }
  return { opened: () => [...modes], close: () => ws.close() }
}

// ─── 脚本化运行 ─────────────────────────────────────────────────────────

/**
 * 一次脚本化的工具调用。`tool` 是浏览器工具的短名（`open_tab`）时自动补 `mcp__browser__`；
 * 其余名字原样发出（`read`、`mcp__ssh__exec`、退役的旧 `browser`）。
 */
export interface ScriptedCall {
  id: string
  tool: string
  args: Record<string, unknown>
}

/**
 * 一次调用落定时的结果：取自会话视图里落盘的工具块（P3-08 起工具结果不再是事件）。只声明断言会读的字段
 */
export interface ToolResultRecord {
  sessionId: string
  toolCallId: string
  toolName: string
  /** 广播给界面的结果文字（图片已换成占位） */
  result: string
  isError: boolean
  details?: Record<string, unknown>
}

/** 一条询问（会话视图的 `asks` 里的请求） */
export interface AskRequest {
  id: string
  kind: string
  toolName: string
  command: string
  description?: string
  policyPrompt?: { text: string; policies: string[] } | null
}

export interface AskEvent extends RecordedEvent {
  request: AskRequest
}

/** 一次运行的产出：按 toolCallId 的工具结果，以及这次运行开始时的事件序号 */
export interface RunOutcome {
  ends: Record<string, ToolResultRecord>
  since: number
}

const toolNameOf = (tool: string): string =>
  (BROWSER_TOOL_NAMES as readonly string[]).includes(tool) ? browserTool(tool) : tool

/** 内置 MCP（browser / ssh / database）在 codemode 常开后统一收拢为 `callers: ['tools']`，须经 `codemode` 沙箱调用 */
const CODEMODE_ROUTED_MCP = /^mcp__(?:browser|ssh|database)__/

function codemodeScriptFor(toolName: string, args: Record<string, unknown>): string {
  return [
    `const __r = await tools[${JSON.stringify(toolName)}](${JSON.stringify(args)});`,
    `if (Array.isArray(__r)) {`,
    `  for (const __b of __r) {`,
    `    if (__b && __b.type === 'image') image(__b);`,
    `    else if (__b && __b.type === 'text') text(__b.text);`,
    `    else text(JSON.stringify(__b));`,
    `  }`,
    `} else if (__r && typeof __r === 'object' && __r.type === 'image') {`,
    `  image(__r);`,
    `} else {`,
    `  return __r;`,
    `}`
  ].join('\n')
}

/**
 * 去掉 `pi-durable/codemode` 输出壳（`Script completed/failed\nWall time …\nOutput:\n` 及失败时的栈/汇总），
 * 还原内层单次 MCP 调用的原始文本，供 E2E 断言直接校验。
 */
function unwrapCodemodeResult(text: string, isError: boolean): string {
  let out = text.replace(/^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n\n?/, '')
  if (isError) {
    out = out
      .replace(/^Script error:\n(?:ToolError|Error): /, '')
      .replace(/\n\nTool calls made before the failure[\s\S]*$/, '')
      .replace(/\n\s+at [\s\S]*$/, '')
  }
  return out
}

/**
 * 排一次 agent 运行：`turns` 的每个元素是一轮 LLM 调用（数组 = 这一轮里并发的几个调用），
 * 最后再排一轮收尾文字。用量写小数值，免得轮末触发自动压缩（见 fakeProvider 文件头）。
 * 内置 MCP（`mcp__browser__*` / `mcp__ssh__*` / `mcp__database__*`）自动包成 `codemode` 脚本调用。
 */
export function scriptRun(
  provider: FakeProvider,
  turns: Array<ScriptedCall | ScriptedCall[]>,
  closing = 'done'
): void {
  const scripted: FakeTurn[] = turns.map((turn) => ({
    toolCalls: (Array.isArray(turn) ? turn : [turn]).map((c) => {
      const name = toolNameOf(c.tool)
      if (CODEMODE_ROUTED_MCP.test(name)) {
        return {
          id: c.id,
          name: 'codemode',
          args: JSON.stringify({ code: codemodeScriptFor(name, c.args) })
        }
      }
      return {
        id: c.id,
        name,
        args: JSON.stringify(c.args)
      }
    }),
    usage: { prompt: 90, completion: 6 }
  }))
  scripted.push({ text: closing, usage: { prompt: 110, completion: 4 } })
  provider.script(...scripted)
}

/** 经 IPC 发一条 prompt，**不等它跑完**（询问用例里整条链会停在等人应答上） */
export async function sendPrompt(main: CdpClient, sid: string, text: string): Promise<void> {
  await main.eval(
    `(() => {
      window.api.agent.prompt({ sessionId: ${JSON.stringify(sid)}, text: ${JSON.stringify(text)} })
        .catch(() => undefined)
      return true
    })()`
  )
}

export interface BrowserDriver {
  /** 排好脚本、发 prompt，回这次运行的起点序号（询问用例：随后 waitAsk / answer / finish） */
  start(sid: string, turns: Array<ScriptedCall | ScriptedCall[]>, prompt?: string): Promise<number>
  /** 等这次运行的 `agent_end`，回按 toolCallId 的工具结果 */
  finish(sid: string, since: number): Promise<RunOutcome>
  /** start + finish：一次不需要人应答的运行 */
  run(
    sid: string,
    turns: Array<ScriptedCall | ScriptedCall[]>,
    prompt?: string
  ): Promise<RunOutcome>
  /**
   * 等这次运行里**下一条还没取过的**询问 —— 一次运行里挂两张卡（导航被拒之后再走 cdp）时，
   * 连调两次拿到的是两张不同的卡。询问的 id 就是模型那边的 toolCallId，所以按 id 去重。
   */
  waitAsk(sid: string, since: number): Promise<AskRequest>
  /** 应答一条询问（`remember` = 「允许并记住」，只对路径询问有意义） */
  answer(sid: string, requestId: string, allowed: boolean, remember?: boolean): Promise<void>
  /**
   * 起点之后这条会话的某类事件（只剩余项与生命周期：`browser_event` / `runtime_event` / `agent_end`…）。
   * 内容类事件 P3-08 起不再广播 —— 传 `tool_end` / `input_request` 之类直接抛，免得「没有事件」的断言
   * 空跑成绿的：结果用 `resultsSince`，询问用 `asksSince`
   */
  eventsSince<T extends RecordedEvent = RecordedEvent>(
    since: number,
    type: string,
    sid?: string
  ): Promise<T[]>
  /**
   * 起点之后挂起过几张询问卡（`ask_count` 余项的上升，见 seed.ts `asksRaisedIn`；不给 `sid` = 所有会话
   * 合计）—— 「这一路没问」断成 `toBe(0)`
   */
  asksSince(since: number, sid?: string): Promise<number>
  /** 这次运行（`start` 交回的起点）之后这条会话里落盘的工具结果（视图里起点之后的消息） */
  resultsSince(sid: string, since: number): Promise<ToolResultRecord[]>
}

/** P3-08 起删掉的内容类事件 —— 等它 / 断它「没有」都是空跑 */
const DELETED_EVENT_TYPES = new Set([
  'tool_start',
  'tool_end',
  'input_request',
  'input_request_resolved',
  'user_message',
  'toolcall_generating',
  'message_start',
  'message_update',
  'message_end',
  'text_delta',
  'thinking_delta',
  'assistant_message'
])

export function browserDriver(opts: {
  main: CdpClient
  provider: FakeProvider
  events: EventRecorder
}): BrowserDriver {
  const { main, provider, events } = opts
  /** waitAsk 已经交出去的询问 id */
  const taken = new Set<string>()
  /** 每次运行（起点序号）里 waitAsk 交出过几张卡 */
  const asksTaken = new Map<number, number>()
  const eventsSince = async <T extends RecordedEvent = RecordedEvent>(
    since: number,
    type: string,
    sid?: string
  ): Promise<T[]> => {
    if (DELETED_EVENT_TYPES.has(type)) {
      throw new Error(`'${type}' is no longer a chat event (P3-08): read the session view instead`)
    }
    return (await events.allSince<T>(since)).filter(
      (e) => e.type === type && (sid === undefined || e.sessionId === sid)
    )
  }
  const asksSince = async (since: number, sid?: string): Promise<number> => {
    const counts = (await events.allSince<RecordedEvent & { count?: number }>(since)).filter(
      (e) => e.type === 'ask_count' && (sid === undefined || e.sessionId === sid)
    )
    const previous = new Map<string, number>()
    let raised = 0
    for (const e of counts) {
      const count = e.count ?? 0
      const before = previous.get(e.sessionId) ?? 0
      if (count > before) raised += count - before
      previous.set(e.sessionId, count)
    }
    return raised
  }
  const probe = syncProbe(main)
  /** 每次运行开始时视图里已有的消息 id（这次运行的工具结果只取之后落盘的） */
  const before = new Map<number, Set<string>>()
  const start = async (
    sid: string,
    turns: Array<ScriptedCall | ScriptedCall[]>,
    prompt = 'go'
  ): Promise<number> => {
    scriptRun(provider, turns)
    const since = await events.mark()
    const view = await probe.viewOf(sid)
    before.set(since, new Set((view?.messages ?? []).map((m) => m.id)))
    await sendPrompt(main, sid, prompt)
    return since
  }
  /** 视图里起点之后落盘的工具结果 */
  const resultsIn = (sid: string, since: number, messages: ChatMessage[]): ToolResultRecord[] => {
    const known = before.get(since) ?? new Set<string>()
    return toolResultsIn(messages.filter((m) => !known.has(m.id))).map((r) => ({
      sessionId: sid,
      toolCallId: r.toolCallId,
      toolName: r.toolName,
      result: r.toolName === 'codemode' ? unwrapCodemodeResult(r.result, r.isError) : r.result,
      isError: r.isError,
      ...(r.details === undefined
        ? {}
        : { details: r.details as unknown as Record<string, unknown> })
    }))
  }
  const finish = async (sid: string, since: number): Promise<RunOutcome> => {
    await events.waitFor('agent_end', { sessionId: sid, since, timeoutMs: 60_000 })
    const view = await probe.waitView(sid, (v) => v.run.state !== 'busy', 30_000)
    const ends: Record<string, ToolResultRecord> = {}
    for (const end of resultsIn(sid, since, view.messages)) ends[end.toolCallId] = end
    return { ends, since }
  }
  return {
    start,
    finish,
    run: async (sid, turns, prompt) => finish(sid, await start(sid, turns, prompt)),
    waitAsk: async (sid, since) => {
      // 询问在会话视图里（P3-08）
      const view = await probe.waitView(
        sid,
        (v) => v.asks.some((a) => !taken.has(a.id)),
        30_000,
        `next ask in session ${sid}`
      )
      const request = view.asks.find((a) => !taken.has(a.id))! as unknown as AskRequest
      taken.add(request.id)
      // 视图里冒出的每张卡也得在 `ask_count` 余项里数得到 —— `asksSince(...) === 0` 的「没问」断言
      // 靠的就是这个计数，这里顺手证明它不是恒为 0
      const n = (asksTaken.get(since) ?? 0) + 1
      asksTaken.set(since, n)
      await until(
        async () => ((await asksSince(since, sid)) >= n ? true : null),
        `ask_count rise for ask #${n} of run ${since} in ${sid}`,
        10_000
      )
      return request
    },
    answer: async (sid, requestId, allowed, remember = false) => {
      await main.eval(
        `window.api.agent.respondToInput(${JSON.stringify({
          sessionId: sid,
          requestId,
          response: {
            kind: 'ask',
            allowed,
            ...(remember ? { extra: { rememberPath: true } } : {})
          }
        })})`
      )
    },
    eventsSince,
    asksSince,
    resultsSince: async (sid, since) =>
      resultsIn(sid, since, (await probe.viewOf(sid))?.messages ?? [])
  }
}

/** `open_tab` 结果里的短号 tab id（`Opened <url> in new tab t3. …`） */
export function tabIdOf(result: string): string {
  const m = /in new tab (t\d+)/.exec(result)
  if (!m) throw new Error(`no tab id in open_tab result: ${result}`)
  return m[1]
}

/** 快照里某个可访问名字的元素 uid（行形如 `  - uid=e7 textbox "Name"`） */
export function uidOf(snapshot: string, role: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`uid=(\\w+) ${role} "${escaped}"`).exec(snapshot)
  if (!m) throw new Error(`no ${role} "${name}" in snapshot:\n${snapshot}`)
  return m[1]
}
