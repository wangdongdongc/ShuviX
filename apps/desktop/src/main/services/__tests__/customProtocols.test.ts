/**
 * `shuvix-lib://<name>`（services/customProtocols.ts）—— 交互图沙箱里 `<script src>` 能加载的库。
 *
 * 它**不是一个文件服务器**，只是两份随包静态文件的固定地址：名字（URL 的 host）查
 * chat-protocol 的 SANDBOX_LIBS 白名单，命中就回随包文件；路径、查询串、端口一概不看。钉的是：
 *
 *  - CP-1…3 回的是哪份字节、`../` 与查询串改变不了读的文件、白名单之外（含原型链上的名字、
 *    表里的**文件名**而非库名、空 host）一律 404 且不碰磁盘；
 *  - CP-4…6 只认 GET、URL 解析不了回 400、读失败回 500 且**不缓存失败**；
 *  - CP-7 / 8 登记时**没有 bypassCSP** —— 放行写在策略里（渲染页 CSP 的 script-src 显式列了
 *    `shuvix-lib:`），而不是协议一句话绕过。页面 CSP 也不许出现 'unsafe-eval'。
 *
 * electron 整个换成假件（protocol 两个登记口是间谍）；libs 目录指向仓库里真实的
 * `apps/desktop/resources/sandbox-libs`（paths.ts 的未打包分支在 vitest 下落点不对，所以顶掉
 * getSandboxLibsDir，理由同 builtinAgentsDir.test.ts）；`fs/promises` 的 readFile 包一层间谍，
 * 默认走真实实现 —— 读了哪个路径、读没读都看得见。
 *
 * 读过的文件缓存在模块级 Map 里：每条用例 resetModules 后重新 import 一份（与 gate.test.ts 同策），
 * 否则「第一次读失败、第二次成功」这类用例会被前面用例的缓存吃掉。
 *
 * 注意 Node 的 URL 不会像 Chromium 那样把 standard scheme 的 host 转小写 / 规范化，所以这里不钉
 * `shuvix-lib://Chart.js` 或 `shuvix-lib:chart.js` 的行为 —— 那只能在真 Chromium 里看。
 *
 * `shuvix-preview://` / `shuvix-media://`（server mode phase D 把读法抽到 fileServing.ts / fileResponse.ts 与
 * 网络服务共用之后，桌面的行为**一个字节都不能变**）：处理器从 `protocol.handle` 的登记里取出来直接调，
 * 会话解析的两个依赖（resolveProjectConfig / resolveReadPath）是间谍，文件是临时目录里的真文件。
 *
 *  - CP-9  绝对路径的 a.png → 200，头恰是 Accept-Ranges / Content-Length / Content-Type；字节一致；
 *          扩展名不分大小写；不认识的扩展名 → application/octet-stream
 *  - CP-10 Range：一段 → 206（Content-Range / Content-Length / 切片）；`bytes=3-` 到尾；`bytes=-4` 仍按旧读法
 *          （0..4）；落在文件外 → 416（Content-Range 是 `bytes *` 斜杠总长）；多段 / 别的单位 → 200 整个
 *  - CP-11 相对路径按会话的工作目录解析（两个依赖的调用与参数）；缺 session 或 path → 400，依赖都不调
 *  - CP-12 文件不在 → 500 `Internal error` + 一条 warn（桌面保持 500；网络路由回 404）
 *  - CP-13 shuvix-media：pathname 解码后交 net.fetch 一次（file://），结果原样交回
 *
 * `shown:<sha256>.<ext>`（show_image 的快照引用，docs/show-image-design.md §4.4）：到会话自己的快照目录里取，
 * 不按工作目录解析。paths 的 mock 里 `getShownImagesDir` 指向临时目录，`isSafeSessionId` 用真实现：
 *
 *  - CP-14 合法引用 → 200、快照目录里那份字节、image/png；resolveProjectConfig / resolveReadPath 都不调
 *  - CP-15 形状不对的 `shown:`（`../x.png`、大写十六进制）照普通相对路径解析（resolveReadPath 拿到原串）
 *  - CP-16 合法引用 + 不安全的会话 id → 不从快照目录取（resolveReadPath 被调）；引用合法但快照不在 → 500（同 CP-12）
 *
 * `library:<id>`（文件库 L1，docs/file-library-l1-tests.md §7.3）：按 id 到库里取当前版本，与会话无关。paths 的 mock 里
 * `getLibraryFilesDir` 指向临时目录；元数据表经 `setLibraryTable` 注入一个假表（每条用例重新导入后注入）：
 *
 *  - CP-LIB-1 `?session=<任意，含不存在的 'library'>&path=library:ID` → 200、库文件的字节、image/png；
 *             resolveProjectConfig / resolveReadPath 都不调
 *  - CP-LIB-2 `library:ID` 在回收站或库里没有 → 不是 200（同文件不在时的 500），resolveReadPath 不调（不退回工作目录）；
 *             `library:not-an-id` → resolveReadPath 拿到原串（与形状不对的 `shown:` 同样处理，有意如此）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** `apps/desktop/src/main/services/__tests__` 往上六层 */
const REPO_ROOT = resolve(HERE, '../../../../../..')

const state = vi.hoisted(() => ({
  libsDir: '',
  shownBase: '',
  libraryRoot: '',
  registerSchemesAsPrivileged: vi.fn(),
  handle: vi.fn(),
  warn: vi.fn(),
  readFile: vi.fn(),
  netFetch: vi.fn(),
  resolveProjectConfig: vi.fn(),
  resolveReadPath: vi.fn()
}))

vi.mock('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: state.registerSchemesAsPrivileged,
    handle: state.handle
  },
  net: { fetch: (...args: unknown[]): unknown => state.netFetch(...args) }
}))
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  const readFile = (...args: unknown[]): unknown => state.readFile(...args)
  return { ...actual, default: { ...actual, readFile }, readFile }
})
vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  const { join: joinPath } = await import('node:path')
  return {
    getSandboxLibsDir: () => state.libsDir,
    // show_image 的快照目录：基址指到临时目录；会话 id 的安全判断用真实现
    getShownImagesDir: (sessionId: string) => joinPath(state.shownBase, sessionId),
    // 文件库的根：临时目录
    getLibraryFilesDir: () => state.libraryRoot,
    isSafeSessionId: actual.isSafeSessionId
  }
})
// 预览路径的解析只在会话存在时才用工作目录（会话不在不建临时工作区）：这里的会话一律当作存在
vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: () => 'host',
  resolveSessionExecEnv: vi.fn()
}))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: vi.fn(),
  isExternalDefaultExecd: () => false
}))
vi.mock('../../utils/toolUtils/controlPlaneFsPort', () => ({
  isControlPlanePath: () => false
}))
vi.mock('../sessionService', () => ({
  sessionService: { getById: (id: string) => ({ id }) }
}))
vi.mock('../toolContext', () => ({
  resolveProjectConfig: (...args: unknown[]): unknown => state.resolveProjectConfig(...args)
}))
vi.mock('../../utils/toolUtils/pathUtils', () => ({
  resolveReadPath: (...args: unknown[]): unknown => state.resolveReadPath(...args)
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info() {}, warn: state.warn, error() {}, debug() {} })
}))

type Protocols = typeof import('../customProtocols')

/** 重新导入被测模块（库文件缓存全新） */
async function load(): Promise<Protocols> {
  vi.resetModules()
  return await import('../customProtocols')
}

const LIBS_DIR = join(REPO_ROOT, 'apps/desktop/resources/sandbox-libs')
const bytesOf = (file: string): Buffer => readFileSync(join(LIBS_DIR, file))

/** 处理器只读 url 与 method：给一个最小的请求形状 */
const req = (url: string, method = 'GET'): never => ({ url, method }) as never

async function body(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer())
}

/** readFile 被调用时收到的路径 */
const readPaths = (): string[] => state.readFile.mock.calls.map(([path]) => String(path))

beforeEach(async () => {
  state.libsDir = LIBS_DIR
  state.registerSchemesAsPrivileged.mockReset()
  state.handle.mockReset()
  state.warn.mockReset()
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises')
  state.readFile.mockReset()
  state.readFile.mockImplementation((...args: unknown[]) =>
    (actual.readFile as (...a: unknown[]) => Promise<Buffer>)(...args)
  )
  state.netFetch.mockReset()
  state.resolveProjectConfig.mockReset()
  state.resolveReadPath.mockReset()
})

describe('shuvix-lib：按名字白名单回随包文件（CP-1…3）', () => {
  it('CP-1 chart.js / d3.js → 200、text/javascript; charset=utf-8、字节就是随包那份', async () => {
    const { handleSandboxLibRequest } = await load()
    for (const [name, file] of [
      ['chart.js', 'chart.umd.min.js'],
      ['d3.js', 'd3.min.js']
    ]) {
      const res = await handleSandboxLibRequest(req(`shuvix-lib://${name}`))
      expect(res.status, name).toBe(200)
      expect(res.headers.get('Content-Type'), name).toBe('text/javascript; charset=utf-8')
      const got = await body(res)
      expect(got.length, name).toBeGreaterThan(1000)
      expect(got.equals(bytesOf(file)), `${name} 的字节与随包文件不一致`).toBe(true)
    }
  })

  it('CP-2 路径、查询串、端口一概不看：../ 穿越、?x#y、:80 都还是 chart.js 那份；读的路径从不出 libs 目录', async () => {
    const { handleSandboxLibRequest } = await load()
    const chart = bytesOf('chart.umd.min.js')
    for (const url of [
      'shuvix-lib://chart.js/../../etc/passwd',
      'shuvix-lib://chart.js/x?y=1#z',
      'shuvix-lib://chart.js:80/'
    ]) {
      const res = await handleSandboxLibRequest(req(url))
      expect(res.status, url).toBe(200)
      expect((await body(res)).equals(chart), url).toBe(true)
    }
    expect(readPaths().length).toBeGreaterThan(0)
    for (const path of readPaths()) {
      expect(path.startsWith(LIBS_DIR + sep), `读到了 libs 目录之外：${path}`).toBe(true)
    }
  })

  it('CP-3 白名单之外一律 404 且不碰磁盘：未知库、裸名、表里的文件名、原型链上的名字、空 host', async () => {
    const { handleSandboxLibRequest } = await load()
    for (const url of [
      'shuvix-lib://jquery.js',
      'shuvix-lib://chart',
      // 表里的是**库名** → 文件名的映射；文件名本身不是可请求的名字
      'shuvix-lib://chart.umd.min.js',
      'shuvix-lib://__proto__',
      'shuvix-lib://constructor',
      'shuvix-lib://toString',
      'shuvix-lib://hasOwnProperty',
      'shuvix-lib:///chart.js'
    ]) {
      const res = await handleSandboxLibRequest(req(url))
      expect(res.status, url).toBe(404)
    }
    expect(state.readFile).not.toHaveBeenCalled()
  })
})

describe('shuvix-lib：方法、坏地址、读失败（CP-4…6）', () => {
  it('CP-4 只认 GET：POST / HEAD 到 chart.js → 404，不读文件', async () => {
    const { handleSandboxLibRequest } = await load()
    for (const method of ['POST', 'HEAD']) {
      expect((await handleSandboxLibRequest(req('shuvix-lib://chart.js', method))).status).toBe(404)
    }
    expect(state.readFile).not.toHaveBeenCalled()
  })

  it('CP-5 URL 解析不了 → 400', async () => {
    const { handleSandboxLibRequest } = await load()
    const res = await handleSandboxLibRequest(req('shuvix-lib://['))
    expect(res.status).toBe(400)
    expect(state.readFile).not.toHaveBeenCalled()
  })

  it('CP-6 读失败 → 500 并记一条 warn；失败不缓存：文件回来了下一次就 200', async () => {
    const { handleSandboxLibRequest } = await load()
    state.readFile.mockRejectedValueOnce(new Error('ENOENT: gone for a moment'))
    const failed = await handleSandboxLibRequest(req('shuvix-lib://d3.js'))
    expect(failed.status).toBe(500)
    expect(state.warn).toHaveBeenCalledTimes(1)
    expect(String(state.warn.mock.calls[0][0])).toContain('ENOENT')

    const ok = await handleSandboxLibRequest(req('shuvix-lib://d3.js'))
    expect(ok.status).toBe(200)
    expect((await body(ok)).equals(bytesOf('d3.min.js'))).toBe(true)
    expect(state.readFile).toHaveBeenCalledTimes(2)
  })
})

describe('shuvix-lib：登记与页面 CSP（CP-7 / 8）', () => {
  it('CP-7 登记为 standard + secure，**没有** bypassCSP；handler 就是 handleSandboxLibRequest', async () => {
    const mod = await load()
    mod.registerCustomProtocolSchemes()
    expect(state.registerSchemesAsPrivileged).toHaveBeenCalledTimes(1)
    const entries = state.registerSchemesAsPrivileged.mock.calls[0][0] as Array<{
      scheme: string
    }>
    const lib = entries.filter((e) => e.scheme === 'shuvix-lib')
    expect(lib).toHaveLength(1)
    expect(lib[0]).toStrictEqual({
      scheme: 'shuvix-lib',
      privileges: { standard: true, secure: true }
    })

    mod.registerCustomProtocolHandlers()
    const installed = state.handle.mock.calls.filter(([scheme]) => scheme === 'shuvix-lib')
    expect(installed).toHaveLength(1)
    expect(installed[0][1]).toBe(mod.handleSandboxLibRequest)
  })

  it("CP-8 渲染页 index.html 的 CSP：script-src 显式列了 shuvix-lib:（bypassCSP 关着就靠它），哪条指令都没有 'unsafe-eval'", () => {
    const html = readFileSync(join(REPO_ROOT, 'apps/desktop/src/renderer/index.html'), 'utf8')
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1]
    expect(csp, 'index.html 里找不到 meta CSP').toBeTruthy()
    const directives = new Map(
      csp!
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [name, ...tokens] = part.split(/\s+/)
          return [name, tokens] as const
        })
    )
    expect(directives.get('script-src')).toContain('shuvix-lib:')
    for (const [name, tokens] of directives) {
      expect(tokens, name).not.toContain("'unsafe-eval'")
    }
  })
})

// ─── shuvix-preview / shuvix-media（CP-9…13） ───────────────────────────────

type ProtocolHandler = (request: never) => Promise<Response>

/** registerCustomProtocolHandlers 之后某个 scheme 装上的处理器 */
async function handlerFor(scheme: string): Promise<ProtocolHandler> {
  const mod = await load()
  mod.registerCustomProtocolHandlers()
  const installed = state.handle.mock.calls.filter(([s]) => s === scheme)
  expect(installed, `${scheme} 没装处理器`).toHaveLength(1)
  return installed[0][1] as ProtocolHandler
}

/** 处理器只读 url / method / headers.get('range') */
const previewReq = (query: Record<string, string>, headers: Record<string, string> = {}): never =>
  ({
    url: `shuvix-preview://load/?${new URLSearchParams(query).toString()}`,
    method: 'GET',
    headers: new Headers(headers)
  }) as never

/** 64 个可辨认的字节（切片对不对一眼看得出） */
const PAYLOAD = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256))
const N = PAYLOAD.length

let previewTmp: string

describe('shuvix-preview / shuvix-media：phase D 抽出共用读法之后桌面行为不变（CP-9…13）', () => {
  beforeEach(() => {
    previewTmp = mkdtempSync(join(tmpdir(), 'shuvix-preview-'))
    writeFileSync(join(previewTmp, 'a.png'), PAYLOAD)
    writeFileSync(join(previewTmp, 'A.PNG'), PAYLOAD)
    writeFileSync(join(previewTmp, 'x.txt'), 'plain text')
    mkdirSync(join(previewTmp, 'sub'))
    writeFileSync(join(previewTmp, 'sub', 'b.png'), PAYLOAD.subarray(0, 10))
    state.resolveProjectConfig.mockImplementation(() => ({ workingDirectory: previewTmp }))
    state.resolveReadPath.mockImplementation((p: string, cwd: string) => resolve(cwd, p))
  })

  afterEach(() => {
    rmSync(previewTmp, { recursive: true, force: true })
  })

  it('CP-9 绝对路径的 a.png → 200，头恰是三条；字节一致；.PNG 也是 image/png；x.txt → octet-stream', async () => {
    const handle = await handlerFor('shuvix-preview')
    const res = await handle(previewReq({ session: 's1', path: join(previewTmp, 'a.png') }))
    expect(res.status).toBe(200)
    const names: string[] = []
    res.headers.forEach((_value, name) => names.push(name))
    expect(names.sort()).toStrictEqual(['accept-ranges', 'content-length', 'content-type'])
    expect(res.headers.get('Accept-Ranges')).toBe('bytes')
    expect(res.headers.get('Content-Length')).toBe(String(N))
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect((await body(res)).equals(PAYLOAD)).toBe(true)

    const upper = await handle(previewReq({ session: 's1', path: join(previewTmp, 'A.PNG') }))
    expect(upper.headers.get('Content-Type')).toBe('image/png')
    await upper.arrayBuffer()

    const txt = await handle(previewReq({ session: 's1', path: join(previewTmp, 'x.txt') }))
    expect(txt.status).toBe(200)
    expect(txt.headers.get('Content-Type')).toBe('application/octet-stream')
    expect((await body(txt)).toString()).toBe('plain text')
  })

  it('CP-10 Range：一段 → 206 + 切片；bytes=3- 到尾；bytes=-4 仍是 0..4（旧读法）', async () => {
    const handle = await handlerFor('shuvix-preview')
    const path = join(previewTmp, 'a.png')

    const mid = await handle(previewReq({ session: 's1', path }, { range: 'bytes=2-5' }))
    expect(mid.status).toBe(206)
    expect(mid.headers.get('Content-Range')).toBe(`bytes 2-5/${N}`)
    expect(mid.headers.get('Content-Length')).toBe('4')
    expect(mid.headers.get('Accept-Ranges')).toBe('bytes')
    expect(mid.headers.get('Content-Type')).toBe('image/png')
    expect((await body(mid)).equals(PAYLOAD.subarray(2, 6))).toBe(true)

    const tail = await handle(previewReq({ session: 's1', path }, { range: 'bytes=3-' }))
    expect(tail.status).toBe(206)
    expect(tail.headers.get('Content-Range')).toBe(`bytes 3-${N - 1}/${N}`)
    expect(tail.headers.get('Content-Length')).toBe(String(N - 3))
    expect((await body(tail)).equals(PAYLOAD.subarray(3))).toBe(true)

    const suffix = await handle(previewReq({ session: 's1', path }, { range: 'bytes=-4' }))
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('Content-Range')).toBe(`bytes 0-4/${N}`)
    expect((await body(suffix)).equals(PAYLOAD.subarray(0, 5))).toBe(true)
  })

  it('CP-10 落在文件外 → 416 + Content-Range bytes */N；多段 / items= → 200 整个', async () => {
    const handle = await handlerFor('shuvix-preview')
    const path = join(previewTmp, 'a.png')
    for (const range of [`bytes=${N}-`, 'bytes=5-2']) {
      const res = await handle(previewReq({ session: 's1', path }, { range }))
      expect(res.status, range).toBe(416)
      expect(res.headers.get('Content-Range'), range).toBe(`bytes */${N}`)
      expect((await body(res)).length, range).toBe(0)
    }
    for (const range of ['bytes=0-1,3-4', 'items=0-1']) {
      const res = await handle(previewReq({ session: 's1', path }, { range }))
      expect(res.status, range).toBe(200)
      expect(res.headers.get('Content-Range'), range).toBeNull()
      expect((await body(res)).equals(PAYLOAD), range).toBe(true)
    }
  })

  it('CP-11 相对路径按会话的工作目录解析；缺 session 或 path → 400，依赖都不调', async () => {
    const handle = await handlerFor('shuvix-preview')
    const res = await handle(previewReq({ session: 's1', path: 'sub/b.png' }))
    expect(res.status).toBe(200)
    expect(state.resolveProjectConfig).toHaveBeenCalledTimes(1)
    expect(state.resolveProjectConfig).toHaveBeenCalledWith('s1')
    expect(state.resolveReadPath).toHaveBeenCalledTimes(1)
    expect(state.resolveReadPath).toHaveBeenCalledWith('sub/b.png', previewTmp)
    expect((await body(res)).equals(PAYLOAD.subarray(0, 10))).toBe(true)

    state.resolveProjectConfig.mockClear()
    state.resolveReadPath.mockClear()
    const badQueries: Array<Record<string, string>> = [
      { path: 'sub/b.png' },
      { session: 's1' },
      { session: '', path: 'a.png' }
    ]
    for (const query of badQueries) {
      const bad = await handle(previewReq(query))
      expect(bad.status, JSON.stringify(query)).toBe(400)
      expect(await bad.text(), JSON.stringify(query)).toBe('Bad request')
    }
    expect(state.resolveProjectConfig).not.toHaveBeenCalled()
    expect(state.resolveReadPath).not.toHaveBeenCalled()
  })

  it('CP-12 文件不在 → 500 Internal error + 一条 warn', async () => {
    const handle = await handlerFor('shuvix-preview')
    const res = await handle(previewReq({ session: 's1', path: join(previewTmp, 'nope.png') }))
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('Internal error')
    expect(state.warn).toHaveBeenCalledTimes(1)
    expect(String(state.warn.mock.calls[0][0])).toContain('shuvix-preview')
  })

  it('CP-13 shuvix-media：解码后的路径交 net.fetch 一次（file://），结果原样交回', async () => {
    const handle = await handlerFor('shuvix-media')
    const answer = new Response('audio')
    state.netFetch.mockResolvedValue(answer)
    const res = await handle({ url: 'shuvix-media:///tmp/a%20b.mp3', method: 'GET' } as never)
    expect(state.netFetch).toHaveBeenCalledTimes(1)
    expect(state.netFetch).toHaveBeenCalledWith('file:///tmp/a b.mp3')
    expect(res).toBe(answer)
  })
})

// ─── shuvix-preview 的 `shown:` 引用（CP-14…16） ─────────────────────────────

const HASH = 'a'.repeat(64)
const SHOWN_FILE = `${HASH}.png`

describe('shuvix-preview：`shown:` 引用到会话自己的快照目录里取（CP-14…16）', () => {
  beforeEach(() => {
    previewTmp = mkdtempSync(join(tmpdir(), 'shuvix-preview-shown-'))
    state.shownBase = join(previewTmp, 'shown')
    mkdirSync(join(state.shownBase, 'S'), { recursive: true })
    writeFileSync(join(state.shownBase, 'S', SHOWN_FILE), PAYLOAD)
    state.resolveProjectConfig.mockImplementation(() => ({ workingDirectory: previewTmp }))
    state.resolveReadPath.mockImplementation((p: string, cwd: string) => resolve(cwd, p))
  })

  afterEach(() => {
    rmSync(previewTmp, { recursive: true, force: true })
  })

  it('CP-14 shown:<hash>.png → 200、快照那份字节、image/png；两个解析依赖都不调', async () => {
    const handle = await handlerFor('shuvix-preview')
    const res = await handle(previewReq({ session: 'S', path: `shown:${SHOWN_FILE}` }))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(res.headers.get('Content-Length')).toBe(String(N))
    expect((await body(res)).equals(PAYLOAD)).toBe(true)
    expect(state.resolveProjectConfig).not.toHaveBeenCalled()
    expect(state.resolveReadPath).not.toHaveBeenCalled()
  })

  it('CP-15 形状不对的 shown: 引用照普通相对路径解析：resolveReadPath 拿到原串', async () => {
    const handle = await handlerFor('shuvix-preview')
    for (const raw of ['shown:../x.png', `shown:${'A'.repeat(64)}.png`]) {
      state.resolveReadPath.mockClear()
      const res = await handle(previewReq({ session: 'S', path: raw }))
      // 工作目录里没有这个文件：读失败（500），要钉的是它走了普通解析
      expect(res.status, raw).toBe(500)
      expect(state.resolveReadPath, raw).toHaveBeenCalledTimes(1)
      expect(state.resolveReadPath, raw).toHaveBeenCalledWith(raw, previewTmp)
    }
  })

  it('CP-16 合法引用 + 不安全的会话 id → 不从快照目录取；引用合法但快照不在 → 500', async () => {
    const handle = await handlerFor('shuvix-preview')
    // `..` 拼进快照基址就跳出了 shown/：不认，照普通路径解析
    writeFileSync(join(previewTmp, SHOWN_FILE), Buffer.from('outside'))
    const unsafe = await handle(previewReq({ session: '..', path: `shown:${SHOWN_FILE}` }))
    expect(state.resolveReadPath).toHaveBeenCalledTimes(1)
    expect(state.resolveReadPath).toHaveBeenCalledWith(`shown:${SHOWN_FILE}`, previewTmp)
    expect(unsafe.status).toBe(500)
    await unsafe.arrayBuffer()

    state.resolveReadPath.mockClear()
    state.warn.mockClear()
    const missing = await handle(previewReq({ session: 'S', path: `shown:${'b'.repeat(64)}.png` }))
    expect(missing.status).toBe(500)
    expect(await missing.text()).toBe('Internal error')
    expect(state.warn).toHaveBeenCalledTimes(1)
    expect(state.resolveReadPath).not.toHaveBeenCalled()
  })
})

// ─── shuvix-preview 的 `library:` 引用（CP-LIB-1 / 2） ───────────────────────

const LIB_ID = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f10'
const LIB_ID2 = '0199d3a2-0000-7000-8000-000000000000'

describe('shuvix-preview：`library:` 引用到文件库里取（CP-LIB-1 / 2）', () => {
  /** 假表里 LIB_ID 的那一行（deletedAt 可改） */
  let deletedAt: number | null

  /** 装好处理器，并给这次重新导入的 fileLibrary 注入假表 */
  async function libraryHandler(): Promise<ProtocolHandler> {
    const handle = await handlerFor('shuvix-preview')
    const lib = await import('../fileLibrary')
    lib.setLibraryTable({
      findItem: (id: string) =>
        id === LIB_ID
          ? ({
              id: LIB_ID,
              name: 'a.png',
              storage: 'managed',
              externalPath: null,
              currentVersion: 1,
              kind: 'image',
              source: 'note-paste',
              description: null,
              createdAt: 1,
              updatedAt: 1,
              deletedAt,
              sha256: 'x',
              size: N,
              mime: 'image/png',
              fileName: 'a.png',
              width: null,
              height: null,
              durationMs: null
            } as const)
          : null
    } as unknown as Parameters<typeof lib.setLibraryTable>[0])
    return handle
  }

  beforeEach(() => {
    previewTmp = mkdtempSync(join(tmpdir(), 'shuvix-preview-library-'))
    state.libraryRoot = join(previewTmp, 'library')
    mkdirSync(join(state.libraryRoot, LIB_ID.slice(0, 2), LIB_ID), { recursive: true })
    writeFileSync(join(state.libraryRoot, LIB_ID.slice(0, 2), LIB_ID, 'a.png'), PAYLOAD)
    deletedAt = null
    state.resolveProjectConfig.mockImplementation(() => ({ workingDirectory: previewTmp }))
    state.resolveReadPath.mockImplementation((p: string, cwd: string) => resolve(cwd, p))
  })

  afterEach(async () => {
    const lib = await import('../fileLibrary')
    lib.setLibraryTable(null)
    rmSync(previewTmp, { recursive: true, force: true })
  })

  it('CP-LIB-1 library:ID → 200、库文件的字节、image/png；会话是什么都行；两个解析依赖都不调', async () => {
    const handle = await libraryHandler()
    for (const session of ['S', 'library', 'no-such-session']) {
      const res = await handle(previewReq({ session, path: `library:${LIB_ID}` }))
      expect(res.status, session).toBe(200)
      expect(res.headers.get('Content-Type'), session).toBe('image/png')
      expect((await body(res)).equals(PAYLOAD), session).toBe(true)
    }
    // 大写 id 统一成小写
    const upper = await handle(
      previewReq({ session: 'S', path: `library:${LIB_ID.toUpperCase()}` })
    )
    expect(upper.status).toBe(200)
    await upper.arrayBuffer()
    expect(state.resolveProjectConfig).not.toHaveBeenCalled()
    expect(state.resolveReadPath).not.toHaveBeenCalled()
  })

  it('CP-LIB-2 在回收站 / 库里没有 → 不是 200，也不退回工作目录解析', async () => {
    const handle = await libraryHandler()
    // 工作目录里放一个同名的「相对路径」文件：真退回去解析就会读到它
    writeFileSync(join(previewTmp, `library:${LIB_ID2}`), Buffer.from('decoy'))

    deletedAt = 5
    const trashed = await handle(previewReq({ session: 'S', path: `library:${LIB_ID}` }))
    expect(trashed.status).not.toBe(200)
    expect(trashed.status).toBe(500)
    await trashed.arrayBuffer()

    const missing = await handle(previewReq({ session: 'S', path: `library:${LIB_ID2}` }))
    expect(missing.status).not.toBe(200)
    expect((await body(missing)).toString()).not.toBe('decoy')

    expect(state.resolveReadPath).not.toHaveBeenCalled()
    expect(state.resolveProjectConfig).not.toHaveBeenCalled()
  })

  it('CP-LIB-2 library:not-an-id → 照普通相对路径解析：resolveReadPath 拿到原串', async () => {
    const handle = await libraryHandler()
    const res = await handle(previewReq({ session: 'S', path: 'library:not-an-id' }))
    expect(res.status).toBe(500)
    await res.arrayBuffer()
    expect(state.resolveReadPath).toHaveBeenCalledTimes(1)
    expect(state.resolveReadPath).toHaveBeenCalledWith('library:not-an-id', previewTmp)
  })
})
