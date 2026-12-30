/**
 * `frontend/network/fileRoutes.ts`（server mode phase D §D1）—— 网络服务的文件路由：`/files/media`、`/files/preview`、
 * `/files/download`、`/lib/<名字>`。真的 `createNetworkServer` 绑 127.0.0.1 的随机端口（与 server.integration.test.ts
 * 同一套起法），`fileRoutes: () => deps` 现取；deps 的路径解析 / 库读取 / logger.warn 是间谍，文件是临时目录里的真文件。
 * HTTP 用 `node:http`（`agent:false`，自定头，正文按字节收）。
 *
 *   FR-R1  fileRouteOf：四种路由；长得像的不是（`/files/media/`、大小写、`/lib`、`/libx/a`、`/w/x`、`/`）。
 *          networkMediaUrl / PreviewUrl / DownloadUrl 拼的地址 → pathname 落到对应路由，查询参数原样取回
 *   FR-R2  media 绝对路径的 a.png → 200 image/png、accept-ranges、content-length、no-cache、nosniff、没有
 *          content-disposition、字节一致；3 MB 的文件流完整
 *   FR-R3  Range：一段 → 206；到尾；落在外 → 416（content-range `bytes *` 斜杠总长、length 0、no-store、空正文）；
 *          多段 → 200 整个；HEAD 带 / 不带 Range 只回头。后缀范围按 RFC：`bytes=-4` → 最后 4 个字节
 *   FR-R4  空文件 → 200 length 0（不挂住）；`bytes=0-` → 416
 *   FR-R5  400 `Bad request.`（text/plain、nosniff、no-store），解析器一次都不调：缺 path / 空 / 相对 / 带 NUL；
 *          preview 缺 session / 空 session / 缺 path / 带 NUL
 *   FR-R6  404 `Not found.`：文件不在、是目录、preview 解析器抛、解析出目录 / 不在的文件；没有读权限 → 403
 *          `Forbidden.`（root / win32 跳过）
 *   FR-R7  preview：解析器恰调一次（解码后的参数）；MIME 按解析出来的路径；绝对路径也经解析器
 *   FR-R8  download：octet-stream、no-store、attachment（ASCII 回落名 + filename*）；Range 的 206 也带它
 *   FR-R9  attachmentDisposition（纯）：非 ASCII / 引号 / 反斜杠的回落；filename* 的百分号编码；不带 CR/LF；空名
 *   FR-R10 /lib/*（假读取）：名字解码后交读取；200 text/javascript；HEAD 只回头；读不到 → 404；名字里带 `/`
 *          （含编码的）→ 404 且不读；坏的百分号 → 400 且不读；读取抛 → 500 `Internal error.` + 一条带 lib 的 warn
 *   FR-R11 /lib/*（真的 readSandboxLib，libs 目录指向仓库）：两份库的字节；白名单之外（文件名、原型链上的名字、
 *          裸名）→ 404 且不碰磁盘
 *   FR-R12 POST / PUT / PATCH / DELETE / OPTIONS → 405 + allow: GET, HEAD；依赖都不调
 *   FR-R13 没给 fileRoutes / 它回 undefined → 落到静态文件（404，文件不出去）；fileRoutes() 每个请求现取
 *   FR-R14 坏 Host → 421 connection: close；依赖都不调、秘密文件不出去
 *   FR-R15 一个 20 MB 的下载读到第一块就断开 → 下一个请求照样很快 200
 *   FR-R16 能当文档跑脚本的 SVG 带 `Content-Security-Policy: sandbox`；png / pdf / octet-stream 不带 CSP 头
 *
 * `/sessions/shown-image?session=<id>&file=<sha256>.<ext>`（show_image 的快照，归 sessions scope、不过 path 点位）：
 *   FR-R1+  fileRouteOf('/sessions/shown-image') → shown；`/sessions/shown-image/`、`/sessions/shown`、大写、
 *           `/files/shown-image` 都不是；networkShownImageUrl 拼的地址取回原样的两个参数
 *   FR-SH-1 GET → 200 快照字节、image/png、那几条头；解析器恰调一次（解码后的参数）；HEAD 只回头；Range → 206
 *   FR-SH-2 缺 / 空 session、缺 file → 400 `Bad request.`，解析器不调
 *   FR-SH-3 解析器回 undefined、或 deps 里没有它 → 404；解析出不在的文件 → 404
 *   FR-SH-4 不过 path 点位：judgePath 一律拒绝时这条照样 200、judgePath 不调；而 `/files/preview` 的 `shown:` 引用
 *           → 403，judgePath 以 preview 被调
 *   FR-SH-5 .svg 快照带 `Content-Security-Policy: sandbox` + nosniff（web 的 files:open 把标签页直接开到这个地址）
 *   FR-SH-6 POST → 405 + allow: GET, HEAD，解析器不调；没给 fileRoutes → 静态 404，解析器不调
 *
 * `/files/library?id=<库 id>`（文件库 L1，归 files scope、不过 path 点位；docs/file-library-l1-tests.md §7.1）：
 *   FR-LIB-1 fileRouteOf('/files/library') → library；`/files/library/`、`/files/Library`、`/files/libraryx`、`/library/file`
 *            都不是；networkLibraryFileUrl(ID) = `/files/library?id=ID`，取回原 id
 *   FR-LIB-2 GET → 200 image/png、字节一致、accept-ranges + nosniff；解析器恰调一次（解码后的 id）；HEAD 只回头；Range → 206
 *   FR-LIB-3 缺 id / 空 id → 400 且解析器不调；解析器回 undefined、deps 里没有它、解析出不在的文件 → 404
 *   FR-LIB-4 不过 path 点位：judgePath 一律拒绝也 200、不调；`/files/preview?path=library:ID` 照常以 preview 调 judgePath → 403
 *   TL-99…104 留在原位置的库文件（`isLibraryFileExternal` 说是）照普通文件过 path 点位（docs/file-library-timeline-tests.md §9）：
 *            拒 → 403、放行 → 200；托管的、没给判别函数的不判；解析不出、缺 id 时两个都不调
 *   FR-LIB-5 库里的 .svg 带 `Content-Security-Policy: sandbox` + nosniff；POST → 405 + allow: GET, HEAD，解析器不调
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  networkDownloadUrl,
  networkLibraryFileUrl,
  networkMediaUrl,
  networkPreviewUrl,
  networkShownImageUrl
} from '../../../../shared/networkRoutes'
import type { GateVerdict } from '@shuvix/agent-runtime'
import { createNetworkDispatcher } from '../dispatch'
import { attachmentDisposition, fileRouteOf, type FileRouteDeps } from '../fileRoutes'
import { createNetworkLinkHub } from '../networkLinks'
import { createNetworkServer, type NetworkServer, type NetworkServerDeps } from '../server'
import { createNetworkTransport } from '../transport'

const HERE = dirname(fileURLToPath(import.meta.url))
/** `apps/desktop/src/main/frontend/network/__tests__` 往上七层 */
const REPO_ROOT = resolve(HERE, '../../../../../../..')
const LIBS_DIR = join(REPO_ROOT, 'apps/desktop/resources/sandbox-libs')

const fsState = vi.hoisted(() => ({ readFile: vi.fn() }))

// FR-R11 用真的 fileServing：它引 toolContext（会拉起数据库）、pathUtils、paths —— 照 customProtocols.test.ts 顶掉；
// readFile 包一层间谍（缺省走真实现），「碰没碰磁盘」看得见
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  const readFile = (...args: unknown[]): unknown => fsState.readFile(...args)
  return { ...actual, default: { ...actual, readFile }, readFile }
})
vi.mock('../../../utils/paths', () => ({ getSandboxLibsDir: () => LIBS_DIR }))
vi.mock('../../../services/toolContext', () => ({ resolveProjectConfig: vi.fn() }))
vi.mock('../../../services/sessionExecEnv', () => ({
  sessionRuntimeEnvId: () => 'host',
  resolveSessionExecEnv: vi.fn()
}))
vi.mock('../../../utils/toolUtils/controlPlaneFsPort', () => ({
  isControlPlanePath: () => true
}))
vi.mock('../../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: vi.fn(),
  isExternalDefaultExecd: () => false
}))
vi.mock('../../../services/sessionService', () => ({ sessionService: { getById: vi.fn() } }))
vi.mock('../../../utils/toolUtils/pathUtils', () => ({ resolveReadPath: vi.fn() }))

const SECRET = 'TOP-SECRET-FILE-CONTENT'
/** 64 个可辨认的字节 */
const PAYLOAD = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256))
const N = PAYLOAD.length
const LIB_BODY = Buffer.from('/* fake chart.js */ window.Chart = function () {}\n')
/** 快照文件名的形状：64 位小写十六进制 + 扩展名 */
const SHOWN_PNG = `${'a'.repeat(64)}.png`
const SHOWN_SVG = `${'b'.repeat(64)}.svg`

let tmp: string
let rendererDir: string
let server: NetworkServer | undefined
let port: number

interface RouteSpies {
  resolvePreviewPath: ReturnType<typeof vi.fn<(sessionId: string, path: string) => string>>
  readSandboxLib: ReturnType<typeof vi.fn<(name: string) => Promise<Buffer | undefined>>>
  warn: ReturnType<typeof vi.fn<(message: string) => void>>
}
let spies: RouteSpies
let deps: FileRouteDeps

/** 临时目录里的一个文件 */
const at = (...parts: string[]): string => join(tmp, ...parts)

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises')
  fsState.readFile.mockReset()
  fsState.readFile.mockImplementation((...args: unknown[]) =>
    (actual.readFile as (...a: unknown[]) => Promise<Buffer>)(...args)
  )
  tmp = mkdtempSync(join(tmpdir(), 'shuvix-net-files-'))
  rendererDir = at('renderer')
  mkdirSync(rendererDir)
  writeFileSync(join(rendererDir, 'web.html'), '<p>web</p>')
  writeFileSync(at('a.png'), PAYLOAD)
  writeFileSync(at('secret.txt'), SECRET)
  writeFileSync(at('empty.bin'), Buffer.alloc(0))
  mkdirSync(at('sub'))
  writeFileSync(at('sub', 'b.png'), PAYLOAD.subarray(0, 10))
  writeFileSync(at('x.webp'), PAYLOAD.subarray(0, 12))
  writeFileSync(at('demo widget.zip'), PAYLOAD)
  writeFileSync(at('pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
  writeFileSync(at('doc.pdf'), '%PDF-1.4 fake')
  writeFileSync(at('blob.bin'), PAYLOAD.subarray(0, 8))
  mkdirSync(at('shown', 'S'), { recursive: true })
  writeFileSync(at('shown', 'S', SHOWN_PNG), PAYLOAD)
  writeFileSync(
    at('shown', 'S', SHOWN_SVG),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'
  )

  spies = {
    resolvePreviewPath: vi.fn((_sessionId: string, path: string) => resolve(tmp, path)),
    readSandboxLib: vi.fn(async (name: string) => (name === 'chart.js' ? LIB_BODY : undefined)),
    warn: vi.fn()
  }
  deps = {
    resolvePreviewPath: spies.resolvePreviewPath,
    readSandboxLib: spies.readSandboxLib,
    logger: { warn: spies.warn }
  }
  server = undefined
})

afterEach(async () => {
  await server?.stop()
  // FR-R6 的 0 权限文件：先还原权限再删
  try {
    chmodSync(at('locked.png'), 0o644)
  } catch {
    /* 没建过 */
  }
  rmSync(tmp, { recursive: true, force: true })
})

async function boot(overrides: Partial<NetworkServerDeps> = {}): Promise<number> {
  const transport = createNetworkTransport()
  server = createNetworkServer({
    transport,
    dispatcher: createNetworkDispatcher({ definitionOf: transport.definitionOf }),
    links: createNetworkLinkHub({ accept: () => {} }),
    rendererDir: () => rendererDir,
    fileRoutes: () => deps,
    heartbeatMs: 60_000,
    ...overrides
  })
  port = await server.start(0, '127.0.0.1')
  return port
}

interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

function http(
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {}
): Promise<HttpResult> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path,
        headers: options.headers,
        agent: false
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        )
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end()
  })
}

const media = (path: string): string => networkMediaUrl(path)
const preview = (session: string, path: string): string => networkPreviewUrl(session, path)
const download = (path: string): string => networkDownloadUrl(path)

/** 依赖一个都没被调 */
function expectNoDepCalled(): void {
  expect(spies.resolvePreviewPath).not.toHaveBeenCalled()
  expect(spies.readSandboxLib).not.toHaveBeenCalled()
}

/** 一条纯文本错误应答的形状 */
function expectPlain(res: HttpResult, status: number, text: string): void {
  expect(res.status).toBe(status)
  expect(res.body.toString('utf8')).toBe(text)
  expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
  expect(res.headers['x-content-type-options']).toBe('nosniff')
  expect(res.headers['cache-control']).toBe('no-store')
}

const canRestrictReads = process.platform !== 'win32' && process.getuid?.() !== 0

describe('FR-R1 fileRouteOf', () => {
  it('FR-R1 四种路由；长得像的不是', () => {
    expect(fileRouteOf('/files/media')).toBe('media')
    expect(fileRouteOf('/files/preview')).toBe('preview')
    expect(fileRouteOf('/files/download')).toBe('download')
    expect(fileRouteOf('/lib/x')).toBe('lib')
    expect(fileRouteOf('/lib/')).toBe('lib')
    for (const path of [
      '/files/media/',
      '/files/MEDIA',
      '/files/',
      '/files/other',
      '/lib',
      '/libx/a',
      '/w/x',
      '/'
    ]) {
      expect(fileRouteOf(path), path).toBeUndefined()
    }
  })

  it('FR-R1 三个拼地址的函数 → pathname 落到对应路由，参数原样取回', () => {
    const tricky = [
      '/x/a b.png',
      '/x/a&b=c#d?e+f.png',
      '/x/100%.png',
      '/x/%20literal.png',
      '/x/报告 1.png',
      'C:\\a b\\c.png'
    ]
    for (const path of tricky) {
      const m = new URL(networkMediaUrl(path), 'http://h')
      expect(fileRouteOf(m.pathname), path).toBe('media')
      expect(m.searchParams.get('path'), path).toBe(path)

      const d = new URL(networkDownloadUrl(path), 'http://h')
      expect(fileRouteOf(d.pathname), path).toBe('download')
      expect(d.searchParams.get('path'), path).toBe(path)

      const p = new URL(networkPreviewUrl(`s ${path}`, path), 'http://h')
      expect(fileRouteOf(p.pathname), path).toBe('preview')
      expect(p.searchParams.get('session'), path).toBe(`s ${path}`)
      expect(p.searchParams.get('path'), path).toBe(path)
    }
  })
})

describe('FR-R2..FR-R4 media 与 Range', () => {
  beforeEach(async () => {
    await boot()
  })

  it('FR-R2 绝对路径的 a.png → 200 与那几条头，字节一致，没有 content-disposition', async () => {
    const res = await http(media(at('a.png')))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.headers['content-length']).toBe(String(N))
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['content-disposition']).toBeUndefined()
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expectNoDepCalled()
  })

  it('FR-R2 3 MB 的文件流完整', async () => {
    const big = randomBytes(3 * 1024 * 1024)
    writeFileSync(at('big.mp4'), big)
    const res = await http(media(at('big.mp4')))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('video/mp4')
    expect(res.headers['content-length']).toBe(String(big.length))
    expect(res.body.length).toBe(big.length)
    expect(res.body.equals(big)).toBe(true)
  })

  it('FR-R3 一段 → 206 + 切片；bytes=3- 到尾', async () => {
    const mid = await http(media(at('a.png')), { headers: { Range: 'bytes=2-5' } })
    expect(mid.status).toBe(206)
    expect(mid.headers['content-range']).toBe(`bytes 2-5/${N}`)
    expect(mid.headers['content-length']).toBe('4')
    expect(mid.headers['content-type']).toBe('image/png')
    expect(mid.headers['accept-ranges']).toBe('bytes')
    expect(mid.body.equals(PAYLOAD.subarray(2, 6))).toBe(true)

    const tail = await http(media(at('a.png')), { headers: { Range: 'bytes=3-' } })
    expect(tail.status).toBe(206)
    expect(tail.headers['content-range']).toBe(`bytes 3-${N - 1}/${N}`)
    expect(tail.headers['content-length']).toBe(String(N - 3))
    expect(tail.body.equals(PAYLOAD.subarray(3))).toBe(true)
  })

  it('FR-R3 后缀范围按 RFC：bytes=-4 → 最后 4 个字节', async () => {
    const res = await http(media(at('a.png')), { headers: { Range: 'bytes=-4' } })
    expect(res.status).toBe(206)
    expect(res.headers['content-range']).toBe(`bytes ${N - 4}-${N - 1}/${N}`)
    expect(res.headers['content-length']).toBe('4')
    expect(res.body.equals(PAYLOAD.subarray(N - 4))).toBe(true)
  })

  it('FR-R3 落在外 → 416（bytes */N、length 0、no-store、空正文）；多段 → 200 整个', async () => {
    const out = await http(media(at('a.png')), { headers: { Range: `bytes=${N}-` } })
    expect(out.status).toBe(416)
    expect(out.headers['content-range']).toBe(`bytes */${N}`)
    expect(out.headers['content-length']).toBe('0')
    expect(out.headers['cache-control']).toBe('no-store')
    expect(out.body.length).toBe(0)

    const multi = await http(media(at('a.png')), { headers: { Range: 'bytes=0-1,3-4' } })
    expect(multi.status).toBe(200)
    expect(multi.headers['content-range']).toBeUndefined()
    expect(multi.body.equals(PAYLOAD)).toBe(true)
  })

  it('FR-R3 HEAD：带 Range → 206 只有头；不带 → 200 只有头', async () => {
    const ranged = await http(media(at('a.png')), {
      method: 'HEAD',
      headers: { Range: 'bytes=2-5' }
    })
    expect(ranged.status).toBe(206)
    expect(ranged.headers['content-range']).toBe(`bytes 2-5/${N}`)
    expect(ranged.headers['content-length']).toBe('4')
    expect(ranged.body.length).toBe(0)

    const plain = await http(media(at('a.png')), { method: 'HEAD' })
    expect(plain.status).toBe(200)
    expect(plain.headers['content-length']).toBe(String(N))
    expect(plain.headers['content-type']).toBe('image/png')
    expect(plain.body.length).toBe(0)
  })

  it('FR-R4 空文件 → 200 length 0（应答结束、不挂住）；bytes=0- → 416 bytes */0', async () => {
    const res = await http(media(at('empty.bin')))
    expect(res.status).toBe(200)
    expect(res.headers['content-length']).toBe('0')
    expect(res.body.length).toBe(0)

    const ranged = await http(media(at('empty.bin')), { headers: { Range: 'bytes=0-' } })
    expect(ranged.status).toBe(416)
    expect(ranged.headers['content-range']).toBe('bytes */0')
  })
})

describe('FR-R5 / FR-R6 坏请求与读不到', () => {
  beforeEach(async () => {
    await boot()
  })

  it('FR-R5 media / download：缺 path、空、相对、带 NUL → 400，解析器不调', async () => {
    for (const route of ['/files/media', '/files/download']) {
      for (const query of [
        '',
        '?path=',
        '?path=a.png',
        `?path=${encodeURIComponent('/x\0.png')}`
      ]) {
        const res = await http(`${route}${query}`)
        expectPlain(res, 400, 'Bad request.')
      }
    }
    expectNoDepCalled()
  })

  it('FR-R5 preview：缺 session、空 session、缺 path、带 NUL → 400，解析器不调', async () => {
    for (const query of [
      '?path=a.png',
      '?session=&path=a.png',
      '?session=s1',
      '?session=s1&path=',
      `?session=s1&path=${encodeURIComponent('a\0.png')}`
    ]) {
      const res = await http(`/files/preview${query}`)
      expectPlain(res, 400, 'Bad request.')
    }
    expectNoDepCalled()
  })

  it('FR-R6 文件不在 / 是目录 → 404 Not found.', async () => {
    expectPlain(await http(media(at('missing.png'))), 404, 'Not found.')
    expectPlain(await http(media(at('sub'))), 404, 'Not found.')
    expectPlain(await http(download(at('sub'))), 404, 'Not found.')
  })

  it('FR-R6 preview：解析器抛 / 解析出目录 / 解析出不在的文件 → 404', async () => {
    spies.resolvePreviewPath.mockImplementationOnce(() => {
      throw new Error('no such session')
    })
    expectPlain(await http(preview('s1', 'a.png')), 404, 'Not found.')
    spies.resolvePreviewPath.mockImplementationOnce(() => at('sub'))
    expectPlain(await http(preview('s1', 'sub')), 404, 'Not found.')
    spies.resolvePreviewPath.mockImplementationOnce(() => at('gone.png'))
    expectPlain(await http(preview('s1', 'gone.png')), 404, 'Not found.')
    expect(spies.resolvePreviewPath).toHaveBeenCalledTimes(3)
  })

  it.skipIf(!canRestrictReads)(
    'FR-R6 没有读权限 → 403 Forbidden.（先打开文件再写头）',
    async () => {
      writeFileSync(at('locked.png'), PAYLOAD)
      chmodSync(at('locked.png'), 0o000)
      expectPlain(await http(media(at('locked.png'))), 403, 'Forbidden.')
      expectPlain(await http(download(at('locked.png'))), 403, 'Forbidden.')
    }
  )
})

describe('FR-R7 / FR-R8 preview 与 download', () => {
  beforeEach(async () => {
    await boot()
  })

  it('FR-R7 解析器恰调一次（解码后的参数），按解析结果回文件', async () => {
    const res = await http('/files/preview?session=s%201&path=sub%2Fb.png')
    expect(res.status).toBe(200)
    expect(spies.resolvePreviewPath).toHaveBeenCalledTimes(1)
    expect(spies.resolvePreviewPath).toHaveBeenCalledWith('s 1', 'sub/b.png')
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.body.equals(PAYLOAD.subarray(0, 10))).toBe(true)
  })

  it('FR-R7 MIME 按解析出来的路径（原样的 x → …/x.webp → image/webp）；绝对路径也经解析器', async () => {
    spies.resolvePreviewPath.mockImplementationOnce(() => at('x.webp'))
    const res = await http(preview('s1', 'x'))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/webp')
    expect(spies.resolvePreviewPath).toHaveBeenLastCalledWith('s1', 'x')

    const abs = at('a.png')
    const absolute = await http(preview('s1', abs))
    expect(absolute.status).toBe(200)
    expect(spies.resolvePreviewPath).toHaveBeenLastCalledWith('s1', abs)
    expect(spies.resolvePreviewPath).toHaveBeenCalledTimes(2)
    expect(absolute.body.equals(PAYLOAD)).toBe(true)
  })

  it('FR-R8 download：octet-stream、no-store、attachment；Range 的 206 也带它', async () => {
    const disposition = `attachment; filename="demo widget.zip"; filename*=UTF-8''demo%20widget.zip`
    const res = await http(download(at('demo widget.zip')))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['content-disposition']).toBe(disposition)
    expect(res.body.equals(PAYLOAD)).toBe(true)

    const ranged = await http(download(at('demo widget.zip')), {
      headers: { Range: 'bytes=0-3' }
    })
    expect(ranged.status).toBe(206)
    expect(ranged.headers['content-disposition']).toBe(disposition)
    expect(ranged.body.equals(PAYLOAD.subarray(0, 4))).toBe(true)
    expectNoDepCalled()
  })
})

describe('FR-R9 attachmentDisposition', () => {
  it('FR-R9 ASCII 名照原样', () => {
    expect(attachmentDisposition('a.zip')).toBe(
      `attachment; filename="a.zip"; filename*=UTF-8''a.zip`
    )
  })

  it('FR-R9 非 ASCII → 回落名用 _，filename* 是 UTF-8 百分号编码', () => {
    expect(attachmentDisposition('报告.zip')).toBe(
      `attachment; filename="__.zip"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.zip`
    )
  })

  it('FR-R9 引号与反斜杠 → 回落名用 _，filename* 编码成 %22 / %5C', () => {
    const value = attachmentDisposition('a"b\\c.zip')
    expect(value).toContain('filename="a_b_c.zip"')
    expect(value).toContain(`filename*=UTF-8''a%22b%5Cc.zip`)
  })

  it("FR-R9 ' ( ) * 在 filename* 里也编码（RFC 5987 的 attr-char 没有它们）", () => {
    const value = attachmentDisposition("it's (1)*.zip")
    expect(value).toContain(`filename*=UTF-8''it%27s%20%281%29%2A.zip`)
  })

  it('FR-R9 CR / LF 进不了头的值', () => {
    const value = attachmentDisposition('a\r\nb.zip')
    expect(value).not.toMatch(/[\r\n]/)
    expect(value).toContain('filename="a__b.zip"')
  })

  it('FR-R9 空名 → filename="download"', () => {
    expect(attachmentDisposition('')).toContain('filename="download"')
  })
})

describe('FR-R10 /lib/*（假读取）', () => {
  beforeEach(async () => {
    await boot()
  })

  it('FR-R10 /lib/chart.js → 读取收到 chart.js；200 与那几条头；HEAD 同样的头、空正文', async () => {
    const res = await http('/lib/chart.js')
    expect(res.status).toBe(200)
    expect(spies.readSandboxLib).toHaveBeenCalledWith('chart.js')
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(res.headers['content-length']).toBe(String(LIB_BODY.length))
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.body.equals(LIB_BODY)).toBe(true)

    const head = await http('/lib/chart.js', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(head.headers['content-length']).toBe(String(LIB_BODY.length))
    expect(head.body.length).toBe(0)
  })

  it('FR-R10 名字先解码、查询串不算：/lib/chart%2Ejs 与 /lib/chart.js?v=1 → chart.js', async () => {
    for (const path of ['/lib/chart%2Ejs', '/lib/chart.js?v=1']) {
      spies.readSandboxLib.mockClear()
      const res = await http(path)
      expect(res.status, path).toBe(200)
      expect(spies.readSandboxLib, path).toHaveBeenCalledTimes(1)
      expect(spies.readSandboxLib, path).toHaveBeenCalledWith('chart.js')
    }
  })

  it('FR-R10 读不到 → 404', async () => {
    expectPlain(await http('/lib/jquery.js'), 404, 'Not found.')
    expect(spies.readSandboxLib).toHaveBeenCalledWith('jquery.js')
  })

  it('FR-R10 名字里带 /（含编码的）→ 404，不读', async () => {
    for (const path of ['/lib/chart.js/x', '/lib/%2e%2e%2fweb.html', '/lib/a%2Fb']) {
      expectPlain(await http(path), 404, 'Not found.')
    }
    expect(spies.readSandboxLib).not.toHaveBeenCalled()
  })

  it('FR-R10 坏的百分号 → 400，不读', async () => {
    expectPlain(await http('/lib/%E0%A4%A'), 400, 'Bad request.')
    expect(spies.readSandboxLib).not.toHaveBeenCalled()
  })

  it('FR-R10 读取抛 → 500 Internal error. + 一条带 lib 的 warn', async () => {
    spies.readSandboxLib.mockRejectedValueOnce(new Error('EIO: disk on fire'))
    const res = await http('/lib/chart.js')
    expectPlain(res, 500, 'Internal error.')
    expect(spies.warn).toHaveBeenCalledTimes(1)
    expect(spies.warn.mock.calls[0][0]).toContain('lib')
  })
})

describe('FR-R11 /lib/*（真的 readSandboxLib）', () => {
  it('FR-R11 两份库的字节就是随包那份；白名单之外 → 404 且不碰磁盘', async () => {
    vi.resetModules()
    const { readSandboxLib } = await import('../../../services/fileServing')
    deps = { ...deps, readSandboxLib }
    await boot()

    for (const [name, file] of [
      ['chart.js', 'chart.umd.min.js'],
      ['d3.js', 'd3.min.js']
    ]) {
      const res = await http(`/lib/${name}`)
      expect(res.status, name).toBe(200)
      expect(res.body.equals(readFileSync(join(LIBS_DIR, file))), name).toBe(true)
    }

    fsState.readFile.mockClear()
    for (const name of [
      'chart.umd.min.js',
      'jquery.js',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
      'chart'
    ]) {
      expectPlain(await http(`/lib/${name}`), 404, 'Not found.')
    }
    expect(fsState.readFile).not.toHaveBeenCalled()
  })
})

describe('FR-R12 方法', () => {
  it('FR-R12 POST / PUT / PATCH / DELETE / OPTIONS → 405 + allow: GET, HEAD；依赖都不调', async () => {
    await boot()
    const routes = [
      media(at('a.png')),
      preview('s1', 'a.png'),
      download(at('a.png')),
      '/lib/chart.js'
    ]
    for (const route of routes) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const res = await http(route, { method })
        expect(res.status, `${method} ${route}`).toBe(405)
        expect(res.headers.allow, `${method} ${route}`).toBe('GET, HEAD')
        expect(res.body.toString(), `${method} ${route}`).toBe('Method not allowed.')
      }
    }
    expectNoDepCalled()
  })
})

describe('FR-R13 没有文件路由', () => {
  it('FR-R13 没给 fileRoutes → 落到静态文件 404，文件不出去', async () => {
    await boot({ fileRoutes: undefined })
    for (const path of [media(at('secret.txt')), '/lib/chart.js']) {
      const res = await http(path)
      expect(res.status, path).toBe(404)
      expect(res.body.toString(), path).toBe('Not found.')
      expect(res.body.toString(), path).not.toContain(SECRET)
    }
    expectNoDepCalled()
  })

  it('FR-R13 fileRoutes() 每个请求现取：先回 undefined（404），换成依赖之后 200', async () => {
    const routes: { current?: FileRouteDeps } = {}
    await boot({ fileRoutes: () => routes.current })
    const before = await http(media(at('secret.txt')))
    expect(before.status).toBe(404)
    expect(before.body.toString()).not.toContain(SECRET)
    expect((await http('/lib/chart.js')).status).toBe(404)

    routes.current = deps
    const after = await http(media(at('secret.txt')))
    expect(after.status).toBe(200)
    expect(after.body.toString()).toBe(SECRET)
    expect((await http('/lib/chart.js')).status).toBe(200)
  })
})

describe('FR-R14 Host 那道门', () => {
  it('FR-R14 坏 Host → 421 connection: close；依赖不调，秘密不出去', async () => {
    await boot()
    for (const path of [media(at('secret.txt')), '/lib/chart.js', preview('s1', 'secret.txt')]) {
      const res = await http(path, { headers: { Host: `evil.example:${port}` } })
      expect(res.status, path).toBe(421)
      expect(res.headers.connection, path).toBe('close')
      expect(res.body.toString(), path).not.toContain(SECRET)
    }
    expectNoDepCalled()
  })
})

describe('FR-R15 中途断开', () => {
  it('FR-R15 20 MB 的文件读到第一块就断开 → 下一个请求照样很快 200', async () => {
    await boot()
    writeFileSync(at('huge.bin'), Buffer.alloc(20 * 1024 * 1024, 7))
    await new Promise<void>((resolvePromise, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: media(at('huge.bin')), agent: false },
        (res) => {
          expect(res.statusCode).toBe(200)
          res.once('data', () => {
            req.destroy()
            resolvePromise()
          })
        }
      )
      req.on('error', (error) => {
        // 自己断开的那一下不算
        if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error)
      })
      req.end()
    })
    const started = Date.now()
    const next = await http(media(at('a.png')))
    expect(next.status).toBe(200)
    expect(next.body.equals(PAYLOAD)).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('FR-R16 能当文档跑脚本的类型', () => {
  it('FR-R16 SVG 带 Content-Security-Policy: sandbox（media / preview / download 都是）', async () => {
    await boot()
    for (const path of [media(at('pic.svg')), preview('s1', 'pic.svg'), download(at('pic.svg'))]) {
      const res = await http(path)
      expect(res.status, path).toBe(200)
      expect(res.headers['content-type'], path).toBe('image/svg+xml')
      expect(res.headers['content-security-policy'], path).toBe('sandbox')
    }
  })

  it('FR-R16 png / pdf / octet-stream 不带 CSP 头', async () => {
    await boot()
    for (const [file, type] of [
      ['a.png', 'image/png'],
      ['doc.pdf', 'application/pdf'],
      ['blob.bin', 'application/octet-stream']
    ]) {
      const res = await http(media(at(file)))
      expect(res.status, file).toBe(200)
      expect(res.headers['content-type'], file).toBe(type)
      expect(res.headers['content-security-policy'], file).toBeUndefined()
    }
  })
})

// ─── /sessions/shown-image（FR-R1+、FR-SH-1…6） ─────────────────────────────

/** 快照解析器的间谍：S 会话、形状对的文件名 → 临时目录里的快照路径 */
function shownResolver(): ReturnType<
  typeof vi.fn<(sessionId: string, file: string) => string | undefined>
> {
  return vi.fn((sessionId: string, file: string) =>
    /^[0-9a-f]{64}\.(png|svg)$/.test(file) ? at('shown', sessionId, file) : undefined
  )
}

/** 一律拒绝的 path 点位 */
function denyAllJudgePath(): ReturnType<typeof vi.fn<NonNullable<FileRouteDeps['judgePath']>>> {
  return vi.fn(
    (): GateVerdict => ({
      allowed: false,
      decision: { effect: 'deny', reason: 'denied by test' } as GateVerdict['decision'],
      downgraded: false,
      message: 'denied by test'
    })
  )
}

describe('FR-R1+ /sessions/shown-image 的路由', () => {
  it('FR-R1+ fileRouteOf：/sessions/shown-image → shown；长得像的不是', () => {
    expect(fileRouteOf('/sessions/shown-image')).toBe('shown')
    for (const path of [
      '/sessions/shown-image/',
      '/sessions/shown',
      '/sessions/SHOWN-IMAGE',
      '/files/shown-image'
    ]) {
      expect(fileRouteOf(path), path).toBeUndefined()
    }
  })

  it('FR-R1+ networkShownImageUrl 拼的地址 → shown，session / file 原样取回', () => {
    for (const session of ['s 1', 'a&b=c#d?e+f', '100%', '会话 一']) {
      const u = new URL(networkShownImageUrl(session, SHOWN_PNG), 'http://h')
      expect(fileRouteOf(u.pathname), session).toBe('shown')
      expect(u.searchParams.get('session'), session).toBe(session)
      expect(u.searchParams.get('file'), session).toBe(SHOWN_PNG)
    }
  })
})

describe('FR-SH-1…6 /sessions/shown-image', () => {
  let resolveShownImage: ReturnType<typeof shownResolver>

  beforeEach(() => {
    resolveShownImage = shownResolver()
    deps = { ...deps, resolveShownImage }
  })

  it('FR-SH-1 GET → 200 快照字节与那几条头；解析器恰调一次（解码后的参数）', async () => {
    await boot()
    const res = await http(networkShownImageUrl('S', SHOWN_PNG))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.headers['content-length']).toBe(String(N))
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['content-disposition']).toBeUndefined()
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expect(resolveShownImage).toHaveBeenCalledTimes(1)
    expect(resolveShownImage).toHaveBeenCalledWith('S', SHOWN_PNG)
    expectNoDepCalled()

    // 编码过的 session 解码后交给解析器
    resolveShownImage.mockClear()
    const encoded = await http(`/sessions/shown-image?session=s%201&file=${SHOWN_PNG}`)
    expect(encoded.status).toBe(404)
    expect(resolveShownImage).toHaveBeenCalledWith('s 1', SHOWN_PNG)
  })

  it('FR-SH-1 HEAD 只回头；Range → 206 切片', async () => {
    await boot()
    const head = await http(networkShownImageUrl('S', SHOWN_PNG), { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers['content-type']).toBe('image/png')
    expect(head.headers['content-length']).toBe(String(N))
    expect(head.body.length).toBe(0)

    const ranged = await http(networkShownImageUrl('S', SHOWN_PNG), {
      headers: { Range: 'bytes=2-5' }
    })
    expect(ranged.status).toBe(206)
    expect(ranged.headers['content-range']).toBe(`bytes 2-5/${N}`)
    expect(ranged.body.equals(PAYLOAD.subarray(2, 6))).toBe(true)
  })

  it('FR-SH-2 缺 / 空 session、缺 file → 400，解析器不调', async () => {
    await boot()
    for (const query of [
      `?file=${SHOWN_PNG}`,
      `?session=&file=${SHOWN_PNG}`,
      '?session=S',
      '?session=S&file='
    ]) {
      expectPlain(await http(`/sessions/shown-image${query}`), 400, 'Bad request.')
    }
    expect(resolveShownImage).not.toHaveBeenCalled()
  })

  it('FR-SH-3 解析器回 undefined / 解析出不在的文件 / deps 里没有解析器 → 404', async () => {
    await boot()
    expectPlain(await http(networkShownImageUrl('S', 'x.png')), 404, 'Not found.')
    expect(resolveShownImage).toHaveBeenCalledWith('S', 'x.png')

    expectPlain(await http(networkShownImageUrl('S', `${'c'.repeat(64)}.png`)), 404, 'Not found.')

    deps = { ...deps, resolveShownImage: undefined }
    expectPlain(await http(networkShownImageUrl('S', SHOWN_PNG)), 404, 'Not found.')
  })

  it('FR-SH-4 不过 path 点位：judgePath 一律拒绝也 200、不调；/files/preview 的 shown: 引用 → 403', async () => {
    const judgePath = denyAllJudgePath()
    deps = { ...deps, judgePath }
    await boot()
    const res = await http(networkShownImageUrl('S', SHOWN_PNG))
    expect(res.status).toBe(200)
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expect(judgePath).not.toHaveBeenCalled()

    const viaPreview = await http(preview('S', `shown:${SHOWN_PNG}`))
    expect(viaPreview.status).toBe(403)
    expect(viaPreview.body.toString()).toBe('denied by test\n')
    expect(judgePath).toHaveBeenCalledTimes(1)
    expect(judgePath.mock.calls[0][1]).toBe('preview')
  })

  it('FR-SH-5 .svg 快照 → Content-Security-Policy: sandbox + nosniff', async () => {
    await boot()
    const res = await http(networkShownImageUrl('S', SHOWN_SVG))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/svg+xml')
    expect(res.headers['content-security-policy']).toBe('sandbox')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
  })

  it('FR-SH-6 POST → 405 + allow: GET, HEAD，解析器不调', async () => {
    await boot()
    const res = await http(networkShownImageUrl('S', SHOWN_PNG), { method: 'POST' })
    expect(res.status).toBe(405)
    expect(res.headers.allow).toBe('GET, HEAD')
    expect(resolveShownImage).not.toHaveBeenCalled()
  })

  it('FR-SH-6 没给 fileRoutes → 静态 404，解析器不调', async () => {
    await boot({ fileRoutes: undefined })
    const res = await http(networkShownImageUrl('S', SHOWN_PNG))
    expect(res.status).toBe(404)
    expect(res.body.equals(PAYLOAD)).toBe(false)
    expect(resolveShownImage).not.toHaveBeenCalled()
  })
})

// ─── /files/library（FR-LIB-1…5） ─────────────────────────────────────────

const LIB_ID = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f10'
const LIB_SVG_ID = '0199d3a2-0000-7000-8000-000000000000'

/** 库文件解析器的间谍：两个已知 id → 临时目录里的库文件；别的 → undefined */
function libraryResolver(): ReturnType<typeof vi.fn<(itemId: string) => string | undefined>> {
  return vi.fn((itemId: string) =>
    itemId === LIB_ID
      ? at('library', '01', LIB_ID, 'a.png')
      : itemId === LIB_SVG_ID
        ? at('library', '01', LIB_SVG_ID, 'd.svg')
        : undefined
  )
}

describe('FR-LIB-1 /files/library 的路由', () => {
  it('FR-LIB-1 fileRouteOf：/files/library → library；长得像的不是', () => {
    expect(fileRouteOf('/files/library')).toBe('library')
    for (const path of ['/files/library/', '/files/Library', '/files/libraryx', '/library/file']) {
      expect(fileRouteOf(path), path).toBeUndefined()
    }
  })

  it('FR-LIB-1 networkLibraryFileUrl(ID) = /files/library?id=ID，取回原 id', () => {
    expect(networkLibraryFileUrl(LIB_ID)).toBe(`/files/library?id=${LIB_ID}`)
    const u = new URL(networkLibraryFileUrl(LIB_ID), 'http://h')
    expect(fileRouteOf(u.pathname)).toBe('library')
    expect(u.searchParams.get('id')).toBe(LIB_ID)
    // 怪字符也原样取回（解析器自己判形状）
    const odd = 'a&b=c#d?e'
    expect(new URL(networkLibraryFileUrl(odd), 'http://h').searchParams.get('id')).toBe(odd)
  })
})

describe('FR-LIB-2…5 /files/library', () => {
  let resolveLibraryFile: ReturnType<typeof libraryResolver>

  beforeEach(() => {
    mkdirSync(at('library', '01', LIB_ID), { recursive: true })
    writeFileSync(at('library', '01', LIB_ID, 'a.png'), PAYLOAD)
    mkdirSync(at('library', '01', LIB_SVG_ID), { recursive: true })
    writeFileSync(
      at('library', '01', LIB_SVG_ID, 'd.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'
    )
    resolveLibraryFile = libraryResolver()
    deps = { ...deps, resolveLibraryFile }
  })

  it('FR-LIB-2 GET → 200 image/png、字节一致、那几条头；解析器恰调一次（解码后的 id）', async () => {
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_ID))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['content-length']).toBe(String(N))
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expect(resolveLibraryFile).toHaveBeenCalledTimes(1)
    expect(resolveLibraryFile).toHaveBeenCalledWith(LIB_ID)
    expectNoDepCalled()

    resolveLibraryFile.mockClear()
    const encoded = await http(`/files/library?id=${encodeURIComponent(`x y/${LIB_ID}`)}`)
    expect(encoded.status).toBe(404)
    expect(resolveLibraryFile).toHaveBeenCalledWith(`x y/${LIB_ID}`)
  })

  it('FR-LIB-2 HEAD 只回头；Range → 206 切片', async () => {
    await boot()
    const head = await http(networkLibraryFileUrl(LIB_ID), { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers['content-type']).toBe('image/png')
    expect(head.headers['content-length']).toBe(String(N))
    expect(head.body.length).toBe(0)

    const ranged = await http(networkLibraryFileUrl(LIB_ID), { headers: { Range: 'bytes=2-5' } })
    expect(ranged.status).toBe(206)
    expect(ranged.headers['content-range']).toBe(`bytes 2-5/${N}`)
    expect(ranged.body.equals(PAYLOAD.subarray(2, 6))).toBe(true)
  })

  it('FR-LIB-3 缺 id / 空 id → 400 Bad request.，解析器不调', async () => {
    await boot()
    for (const query of ['', '?id=', '?other=1']) {
      expectPlain(await http(`/files/library${query}`), 400, 'Bad request.')
    }
    expect(resolveLibraryFile).not.toHaveBeenCalled()
  })

  it('FR-LIB-3 解析器回 undefined / deps 里没有解析器 / 解析出不在的文件 → 404', async () => {
    await boot()
    expectPlain(
      await http(networkLibraryFileUrl('0199d3a2-0000-7000-8000-0000000000ff')),
      404,
      'Not found.'
    )
    expect(resolveLibraryFile).toHaveBeenCalledTimes(1)

    rmSync(at('library', '01', LIB_ID, 'a.png'))
    expectPlain(await http(networkLibraryFileUrl(LIB_ID)), 404, 'Not found.')

    deps = { ...deps, resolveLibraryFile: undefined }
    expectPlain(await http(networkLibraryFileUrl(LIB_SVG_ID)), 404, 'Not found.')
  })

  it('FR-LIB-4 不过 path 点位：judgePath 一律拒绝也 200、不调；/files/preview 的 library: 引用照常判 → 403', async () => {
    const judgePath = denyAllJudgePath()
    deps = { ...deps, judgePath }
    spies.resolvePreviewPath.mockImplementation((_sessionId: string, path: string) =>
      path === `library:${LIB_ID}` ? at('library', '01', LIB_ID, 'a.png') : resolve(tmp, path)
    )
    await boot()

    const res = await http(networkLibraryFileUrl(LIB_ID))
    expect(res.status).toBe(200)
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expect(judgePath).not.toHaveBeenCalled()

    const viaPreview = await http(preview('S', `library:${LIB_ID}`))
    expect(viaPreview.status).toBe(403)
    expect(viaPreview.body.equals(PAYLOAD)).toBe(false)
    expect(spies.resolvePreviewPath).toHaveBeenCalledWith('S', `library:${LIB_ID}`)
    expect(judgePath).toHaveBeenCalledTimes(1)
    expect(judgePath.mock.calls[0]).toEqual([at('library', '01', LIB_ID, 'a.png'), 'preview'])
  })

  it('FR-LIB-5 库里的 .svg → Content-Security-Policy: sandbox + nosniff', async () => {
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_SVG_ID))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/svg+xml')
    expect(res.headers['content-security-policy']).toBe('sandbox')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
  })

  it('FR-LIB-5 POST → 405 + allow: GET, HEAD，解析器不调', async () => {
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_ID), { method: 'POST' })
    expect(res.status).toBe(405)
    expect(res.headers.allow).toBe('GET, HEAD')
    expect(resolveLibraryFile).not.toHaveBeenCalled()
  })
})

// ─── /files/library：留在原位置的文件过 path 点位（TL-99…104；TL-103 / TL-105 按削减名单略去） ───

describe('TL-99…104 /files/library 的 path 点位', () => {
  let resolveLibraryFile: ReturnType<typeof libraryResolver>
  const libFile = (): string => at('library', '01', LIB_ID, 'a.png')
  const allowAll = (): ReturnType<typeof vi.fn<NonNullable<FileRouteDeps['judgePath']>>> =>
    vi.fn(
      (): GateVerdict => ({
        allowed: true,
        decision: { effect: 'allow' } as GateVerdict['decision'],
        downgraded: false
      })
    )

  beforeEach(() => {
    mkdirSync(at('library', '01', LIB_ID), { recursive: true })
    writeFileSync(libFile(), PAYLOAD)
    resolveLibraryFile = libraryResolver()
    deps = { ...deps, resolveLibraryFile }
  })

  it('TL-99 留在原位置 + 点位拒绝 → 403 规则的话，正文不是文件；judgePath 恰一次 (路径, library)', async () => {
    const judgePath = denyAllJudgePath()
    const isLibraryFileExternal = vi.fn(() => true)
    deps = { ...deps, judgePath, isLibraryFileExternal }
    await boot()

    const res = await http(networkLibraryFileUrl(LIB_ID))

    expect(res.status).toBe(403)
    expect(res.body.toString()).toBe('denied by test\n')
    expect(res.body.equals(PAYLOAD)).toBe(false)
    expect(isLibraryFileExternal).toHaveBeenCalledWith(LIB_ID)
    expect(judgePath).toHaveBeenCalledTimes(1)
    expect(judgePath.mock.calls[0]).toEqual([libFile(), 'library'])
  })

  it('TL-99 给了 deniedText：403 的正文用它', async () => {
    deps = {
      ...deps,
      judgePath: denyAllJudgePath(),
      isLibraryFileExternal: () => true,
      deniedText: () => 'custom refusal'
    }
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_ID))
    expect(res.status).toBe(403)
    expect(res.body.toString()).toBe('custom refusal')
  })

  it('TL-100 留在原位置 + 点位放行 → 200，字节一致', async () => {
    const judgePath = allowAll()
    deps = { ...deps, judgePath, isLibraryFileExternal: () => true }
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_ID))
    expect(res.status).toBe(200)
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expect(judgePath).toHaveBeenCalledTimes(1)
  })

  it('TL-101 托管的文件：一律拒绝的点位也 200，judgePath 不调', async () => {
    const judgePath = denyAllJudgePath()
    const isLibraryFileExternal = vi.fn(() => false)
    deps = { ...deps, judgePath, isLibraryFileExternal }
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_ID))
    expect(res.status).toBe(200)
    expect(res.body.equals(PAYLOAD)).toBe(true)
    expect(isLibraryFileExternal).toHaveBeenCalledWith(LIB_ID)
    expect(judgePath).not.toHaveBeenCalled()
  })

  it('TL-102 deps 里没有 isLibraryFileExternal：不判（FR-LIB-4 的行为不变）', async () => {
    const judgePath = denyAllJudgePath()
    deps = { ...deps, judgePath, isLibraryFileExternal: undefined }
    await boot()
    const res = await http(networkLibraryFileUrl(LIB_ID))
    expect(res.status).toBe(200)
    expect(judgePath).not.toHaveBeenCalled()
  })

  it('TL-104 解析不出的 id → 404，缺 id → 400：判别函数与点位都不调', async () => {
    const judgePath = denyAllJudgePath()
    const isLibraryFileExternal = vi.fn(() => true)
    deps = { ...deps, judgePath, isLibraryFileExternal }
    await boot()
    expectPlain(
      await http(networkLibraryFileUrl('0199d3a2-0000-7000-8000-0000000000ff')),
      404,
      'Not found.'
    )
    expectPlain(await http('/files/library'), 400, 'Bad request.')
    expect(isLibraryFileExternal).not.toHaveBeenCalled()
    expect(judgePath).not.toHaveBeenCalled()
  })
})
