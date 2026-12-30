/**
 * 执行面展示快照（services/shownImages.ts 的 execClient 执行路径）：
 * 位图只拉 4KiB 头嗅探 + 执行面 readImage 原地缩图后落单份快照；GIF / SVG 走 readStream 原样透传并做 20MiB 流式上限门控。
 *
 * 真 utils/paths（userData 指临时目录）+ 真文件系统检查快照目录与字节；五个文件 IO 接缝全部走假 ExecClient。
 *
 *   SIE-01  参数化 PNG / JPEG / WebP：全链路只用 canonical realpath、readImage 参数精确、单份快照无 original、不碰 nativeImage / readStream / fs.readFile
 *   SIE-02  格式以内容嗅探为准（pic.jpg 装 PNG 且 passthrough 仍存 .png；fake.png 装 JPEG → preservePng=false）
 *   SIE-03  readImage.data 带非零 byteOffset 的切片只落 payload
 *   SIE-04  readImage 缺 width/height 时回退头解析；8 字节签名解析不出则不写 width/height 键
 *   SIE-05  HTML 伪图拒绝且只读一次 4KiB 头，不建快照目录、不登记
 *   SIE-06  5 字节残缺 PNG 头（readBytes 只拉 5B）与 0 字节空文件拒绝
 *   SIE-07  stat.size 20971521 精确超限错误句；恰 20971520 放行
 *   SIE-08  realpath 失败（isRemote 规范化 resolved）/ exists=false / is_file=false / 第 2 张出错点名 images[1].path
 *   SIE-09  stat / readBytes 报错统一带 <label>: 前缀且不重复
 *   SIE-10  5MiB SVG（超 4MiB 展示上限、低于 20MiB）readStream 不规则分块完整透传
 *   SIE-11  GIF（>4MiB）readStream 透传并保留宽高
 *   SIE-12  stat.size 骗小 + 流累计超 20MiB → 提前终止流（next 恰 2 次、return 被调）且不写快照
 *   SIE-13  流累计恰好 20971520 字节不抛（> 边界）并完整落盘
 *   SIE-14  不传 execClient 时回落 getDefaultExecClient()
 */
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecClient, FsReadImageResult, FsStatResult } from '@shuvix/exec-client'
import { presentImages } from '../shownImages'

const h = vi.hoisted(() => ({
  root: '',
  userData: '',
  warn: vi.fn(),
  createFromBuffer: vi.fn(),
  recordSessionFiles: vi.fn(),
  readPaths: [] as string[],
  getDefaultExecClient: vi.fn()
}))

vi.mock('../fileLibrary', () => ({
  recordSessionFiles: (...args: unknown[]) => h.recordSessionFiles(...args)
}))

vi.mock('electron', () => ({
  app: {
    getPath: (k: string) => (k === 'userData' ? h.userData : h.root),
    isPackaged: false,
    getAppPath: () => '/'
  },
  nativeImage: { createFromBuffer: (bytes: Buffer) => h.createFromBuffer(bytes) }
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: () => h.getDefaultExecClient(),
  isExternalDefaultExecd: () => false
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: h.warn, error: vi.fn(), debug: vi.fn() })
}))

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>()
  const readFile = ((path: unknown, ...rest: unknown[]) => {
    h.readPaths.push(String(path))
    return (real.readFile as (...a: unknown[]) => Promise<Buffer>)(path, ...rest)
  }) as typeof real.readFile
  return { ...real, default: { ...real, readFile }, readFile }
})

// ─── 夹具 ───────────────────────────────────────────────

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shuvix-shown-exec-')))
h.root = root
h.userData = join(root, 'userData')

const shownDir = (sid: string): string => join(h.userData, 'shown', sid)
const sha = (bytes: Buffer | Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

let seq = 0
const freshSid = (): string => `sie-sess-${++seq}`

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  h.createFromBuffer.mockReset()
  h.createFromBuffer.mockImplementation(() => {
    throw new Error('control-plane nativeImage must not be used')
  })
  h.recordSessionFiles.mockReset()
  h.readPaths.length = 0
  h.getDefaultExecClient.mockReset()
  h.getDefaultExecClient.mockRejectedValue(new Error('unexpected getDefaultExecClient fallback'))
})

/** PNG：签名 + IHDR（宽高大端 uint32 在 16 / 20），共 33B */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'ascii')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

function gifHeader(width: number, height: number, magic = 'GIF89a'): Buffer {
  const b = Buffer.alloc(10)
  b.write(magic, 0, 'ascii')
  b.writeUInt16LE(width, 6)
  b.writeUInt16LE(height, 8)
  return b
}

function jpegHeader(width: number, height: number): Buffer {
  const parts: number[] = [0xff, 0xd8, 0xff, 0xe0, 0x00, 16]
  for (let i = 0; i < 14; i++) parts.push(0)
  parts.push(0xff, 0xc0, 0x00, 0x11, 0x08)
  parts.push((height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff)
  for (let i = 0; i < 6; i++) parts.push(0)
  return Buffer.from(parts)
}

function webpHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(30)
  b.write('RIFF', 0, 'ascii')
  b.write('WEBP', 8, 'ascii')
  b.write('VP8X', 12, 'ascii')
  b.writeUIntLE(width - 1, 24, 3)
  b.writeUIntLE(height - 1, 27, 3)
  return b
}

const padded = (head: Buffer, total: number): Buffer =>
  Buffer.concat([head, Buffer.alloc(Math.max(0, total - head.length))])

const one = (path: string, label = 'images[0].path'): Array<{ path: string; label: string }> => [
  { path, label }
]

interface ReadBytesReply {
  data: Uint8Array
  bytes_read: number
  total_size: number
  eof: boolean
}

function makeFakeExecClient(defaultFixture?: Buffer): {
  client: ExecClient
  realpath: ReturnType<typeof vi.fn>
  stat: ReturnType<typeof vi.fn>
  readBytes: ReturnType<typeof vi.fn>
  readStream: ReturnType<typeof vi.fn>
  readImage: ReturnType<typeof vi.fn>
} {
  const fixture = defaultFixture ?? padded(pngHeader(32, 32), 4096)
  const realpath = vi.fn(async (p: string): Promise<string> => p)
  const stat = vi.fn(
    async (_p: string): Promise<FsStatResult> => ({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: fixture.length
    })
  )
  const readBytes = vi.fn(
    async (_p: string, offset: number, length: number): Promise<ReadBytesReply> => {
      const slice = fixture.subarray(offset, offset + length)
      return {
        data: new Uint8Array(slice),
        bytes_read: slice.length,
        total_size: fixture.length,
        eof: offset + length >= fixture.length
      }
    }
  )
  const readStream = vi.fn(
    (_p: string): AsyncIterable<Uint8Array> =>
      (async function* () {
        for (let i = 0; i < fixture.length; i += 65536) {
          yield new Uint8Array(fixture.subarray(i, i + 65536))
        }
      })()
  )
  const readImage = vi.fn(
    async (_p: string, _opts?: unknown): Promise<FsReadImageResult> => ({
      mime_type: 'image/png',
      format: 'PNG',
      width: 32,
      height: 32,
      original_bytes: fixture.length,
      bytes: fixture.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      data: new Uint8Array(fixture)
    })
  )
  const client = {
    realpath,
    stat,
    readBytes,
    readStream,
    readImage
  } as unknown as ExecClient
  return { client, realpath, stat, readBytes, readStream, readImage }
}

/** 精确比对 rejection 的 error.message（避免 toThrow 子串匹配漏掉前后缀） */
async function expectExactRejection(promise: Promise<unknown>, message: string): Promise<void> {
  let caught: unknown
  let resolved = false
  try {
    await promise
    resolved = true
  } catch (err) {
    caught = err
  }
  if (resolved) throw new Error(`Expected rejection with "${message}", but resolved`)
  expect(caught).toBeInstanceOf(Error)
  expect((caught as Error).message).toBe(message)
}

function makeReadImageResult(
  partial: Partial<FsReadImageResult> & { data: Uint8Array }
): FsReadImageResult {
  return {
    mime_type: 'image/png',
    format: 'PNG',
    original_bytes: 1000,
    bytes: partial.data.byteLength,
    resized: true,
    reencoded: true,
    full_page_capped: false,
    ...partial
  }
}

// ─── SIE-01 / SIE-14 ────────────────────────────────────

describe('SIE-01 · 位图执行面 readImage 快照', () => {
  it.each<{
    ext: string
    sniffed: string
    header: () => Buffer
    outFormat: string
    outMime: string
    outExt: string
  }>([
    {
      ext: 'png',
      sniffed: 'png',
      header: () => pngHeader(3000, 2000),
      outFormat: 'PNG',
      outMime: 'image/png',
      outExt: '.png'
    },
    {
      ext: 'jpg',
      sniffed: 'jpg',
      header: () => jpegHeader(3000, 2000),
      outFormat: 'JPEG',
      outMime: 'image/jpeg',
      outExt: '.jpg'
    },
    {
      ext: 'webp',
      sniffed: 'webp',
      header: () => webpHeader(3000, 2000),
      outFormat: 'JPEG',
      outMime: 'image/jpeg',
      outExt: '.jpg'
    }
  ])(
    'SIE-01 $ext 源：只碰 canonical source、readImage opts 精确、JPEG → .jpg、单份快照无 original',
    async ({ ext, header, outFormat, outMime, outExt }) => {
      const sid = freshSid()
      const source = `/canonical/real-dir/photo.${ext}`
      const aliasPath = `/alias-dir/link.${ext}`
      const outBytes = Buffer.from(`resized-${ext}-display-payload`)
      const head = padded(header(), 4096)

      const fake = makeFakeExecClient(head)
      fake.realpath.mockResolvedValue(source)
      fake.stat.mockResolvedValue({
        exists: true,
        is_file: true,
        is_dir: false,
        is_symlink: false,
        size: 18 * 1024 * 1024
      })
      fake.readImage.mockResolvedValue(
        makeReadImageResult({
          mime_type: outMime,
          format: outFormat,
          width: 2048,
          height: 1365,
          reencoded: true,
          data: new Uint8Array(outBytes)
        })
      )

      const [image] = await presentImages({
        sessionId: sid,
        workingDirectory: '/alias-dir',
        images: one(aliasPath),
        execClient: fake.client
      })

      // ① stat / readBytes / readImage 全部只收到 canonical source
      expect(fake.realpath).toHaveBeenCalledWith(aliasPath)
      for (const fn of [fake.stat, fake.readBytes, fake.readImage]) {
        expect(fn).toHaveBeenCalledTimes(1)
        expect(fn.mock.calls[0][0]).toBe(source)
      }
      // ② readBytes 精确 (source, 0, 4096)
      expect(fake.readBytes.mock.calls[0]).toStrictEqual([source, 0, 4096])
      // ③ readImage opts 精确
      expect(fake.readImage.mock.calls[0][1]).toStrictEqual({
        maxEdge: 2048,
        maxBytes: 4 * 1024 * 1024,
        minTokenSavingRatio: 0,
        preservePng: ext === 'png',
        maxOriginalBytes: 20 * 1024 * 1024
      })
      // ④ readStream / fs.readFile / nativeImage 0 次
      expect(fake.readStream).not.toHaveBeenCalled()
      expect(h.readPaths).toStrictEqual([])
      expect(h.createFromBuffer).not.toHaveBeenCalled()
      // ⑤ ShownImage 精确且无 original
      expect(image).toStrictEqual({
        file: `${sha(outBytes)}${outExt}`,
        source,
        mimeType: outMime,
        width: 2048,
        height: 1365,
        bytes: outBytes.length
      })
      expect(image).not.toHaveProperty('original')
      expect(image.file.endsWith('.jpeg')).toBe(false)
      // ⑥ 快照目录只有 1 个文件且字节一致
      expect(readdirSync(shownDir(sid))).toStrictEqual([image.file])
      expect(readFileSync(join(shownDir(sid), image.file)).equals(outBytes)).toBe(true)
    }
  )
})

// ─── SIE-02 ─────────────────────────────────────────────

describe('SIE-02 · 格式以内容嗅探为准', () => {
  it('SIE-02 ① pic.jpg 装 PNG：preservePng=true，passthrough 快照扩展名与 MIME 按内容存 .png / image/png', async () => {
    const sid = freshSid()
    const pngBytes = padded(pngHeader(320, 200), 4096)
    const fake = makeFakeExecClient(pngBytes)
    fake.readImage.mockResolvedValue(
      makeReadImageResult({
        mime_type: 'image/jpeg',
        format: 'JPEG',
        width: 320,
        height: 200,
        reencoded: false,
        resized: false,
        data: new Uint8Array(pngBytes)
      })
    )

    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one('/work/pic.jpg'),
      execClient: fake.client
    })

    expect(fake.readImage.mock.calls[0][1]).toMatchObject({ preservePng: true })
    expect(image.file).toBe(`${sha(pngBytes)}.png`)
    expect(image.mimeType).toBe('image/png')
    expect(readFileSync(join(shownDir(sid), image.file)).equals(pngBytes)).toBe(true)
  })

  it('SIE-02 ② fake.png 装 JPEG：readImage 收到 preservePng=false', async () => {
    const sid = freshSid()
    const jpgHead = padded(jpegHeader(3000, 2000), 4096)
    const fake = makeFakeExecClient(jpgHead)
    fake.readImage.mockResolvedValue(
      makeReadImageResult({
        mime_type: 'image/jpeg',
        format: 'JPEG',
        width: 2048,
        height: 1365,
        data: new Uint8Array(Buffer.from('jpeg-out'))
      })
    )

    await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one('/work/fake.png'),
      execClient: fake.client
    })
    expect(fake.readImage.mock.calls[0][1]).toMatchObject({ preservePng: false })
  })
})

// ─── SIE-03 / SIE-04 ────────────────────────────────────

describe('SIE-03 / SIE-04 · readImage 返回字节切片与尺寸回退', () => {
  it('SIE-03 byteOffset 非零的 Uint8Array 切片：落盘只含那 409 字节 payload', async () => {
    const sid = freshSid()
    const backing = new Uint8Array(17 + 409 + 23)
    backing.fill(0xee, 0, 17)
    backing.fill(0x11, 17 + 409)
    for (let i = 0; i < 409; i++) backing[17 + i] = i % 251
    const view = backing.subarray(17, 17 + 409)
    expect(view.byteOffset).toBe(17)

    const fake = makeFakeExecClient()
    fake.readImage.mockResolvedValue(makeReadImageResult({ width: 64, height: 32, data: view }))
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one('/work/crop.png'),
      execClient: fake.client
    })
    const onDisk = readFileSync(join(shownDir(sid), image.file))
    expect(onDisk.byteLength).toBe(409)
    expect(onDisk.equals(Buffer.from(backing.buffer, 17, 409))).toBe(true)
    expect(image.bytes).toBe(409)
  })

  it('SIE-04 ① readImage 无 width/height → 回退解析出 64×32 PNG 头尺寸', async () => {
    const sid = freshSid()
    const bytes = padded(pngHeader(64, 32), 1024)
    const fake = makeFakeExecClient(bytes)
    fake.readImage.mockResolvedValue(
      makeReadImageResult({
        width: undefined,
        height: undefined,
        reencoded: false,
        data: new Uint8Array(bytes)
      })
    )
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one('/work/64.png'),
      execClient: fake.client
    })
    expect(image).toMatchObject({ width: 64, height: 32 })
    expect(existsSync(join(shownDir(sid), image.file))).toBe(true)
  })

  it('SIE-04 ② data 仅 8 字节 PNG 签名解析不出尺寸 → 结果不含 width/height 键但正常落盘', async () => {
    const sid = freshSid()
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const fake = makeFakeExecClient(padded(pngHeader(10, 10), 4096))
    fake.readImage.mockResolvedValue(
      makeReadImageResult({
        width: undefined,
        height: undefined,
        reencoded: false,
        data: new Uint8Array(sig)
      })
    )
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one('/work/sig.png'),
      execClient: fake.client
    })
    expect(image).not.toHaveProperty('width')
    expect(image).not.toHaveProperty('height')
    expect(image).toMatchObject({ file: `${sha(sig)}.png`, mimeType: 'image/png', bytes: 8 })
    expect(readFileSync(join(shownDir(sid), image.file)).equals(sig)).toBe(true)
  })
})

// ─── SIE-05 / SIE-06 ────────────────────────────────────

describe('SIE-05 / SIE-06 · 非图片与残缺头拒绝', () => {
  it('SIE-05 10MiB HTML 内嵌 <svg> → 精确格式错误，readBytes 只 1 次，不落盘不登记', async () => {
    const sid = freshSid()
    const source = '/remote/html.png'
    const htmlHead = Buffer.alloc(4096, 0x20)
    Buffer.from('<!doctype html><html><body><svg>', 'utf8').copy(htmlHead, 0)
    const fake = makeFakeExecClient(htmlHead)
    fake.stat.mockResolvedValue({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: 10 * 1024 * 1024
    })

    await expectExactRejection(
      presentImages({
        sessionId: sid,
        workingDirectory: '/work',
        images: one(source, 'sie5.label'),
        execClient: fake.client
      }),
      `sie5.label: ${source} is not a PNG, JPEG, GIF, WebP or SVG image`
    )
    expect(fake.readBytes).toHaveBeenCalledTimes(1)
    expect(fake.readBytes.mock.calls[0]).toStrictEqual([source, 0, 4096])
    expect(fake.readImage).not.toHaveBeenCalled()
    expect(fake.readStream).not.toHaveBeenCalled()
    expect(h.createFromBuffer).not.toHaveBeenCalled()
    expect(existsSync(shownDir(sid))).toBe(false)
    expect(h.recordSessionFiles).not.toHaveBeenCalled()
  })

  it('SIE-06 ① size=5 残缺 PNG 头 → readBytes 只拉 (source, 0, 5) 并报格式错误；② size=0 空文件同样拒绝', async () => {
    const sid1 = freshSid()
    const source1 = '/remote/tiny.png'
    const fake1 = makeFakeExecClient(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]))
    fake1.stat.mockResolvedValue({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: 5
    })
    await expectExactRejection(
      presentImages({
        sessionId: sid1,
        workingDirectory: '/work',
        images: one(source1, 'L1'),
        execClient: fake1.client
      }),
      `L1: ${source1} is not a PNG, JPEG, GIF, WebP or SVG image`
    )
    expect(fake1.readBytes).toHaveBeenCalledTimes(1)
    expect(fake1.readBytes.mock.calls[0]).toStrictEqual([source1, 0, 5])
    expect(fake1.readImage).not.toHaveBeenCalled()
    expect(fake1.readStream).not.toHaveBeenCalled()

    const sid2 = freshSid()
    const source2 = '/remote/empty.png'
    const fake2 = makeFakeExecClient(Buffer.alloc(0))
    fake2.stat.mockResolvedValue({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: 0
    })
    await expectExactRejection(
      presentImages({
        sessionId: sid2,
        workingDirectory: '/work',
        images: one(source2, 'L2'),
        execClient: fake2.client
      }),
      `L2: ${source2} is not a PNG, JPEG, GIF, WebP or SVG image`
    )
    expect(fake2.readImage).not.toHaveBeenCalled()
    expect(fake2.readStream).not.toHaveBeenCalled()
    expect(existsSync(shownDir(sid1))).toBe(false)
    expect(existsSync(shownDir(sid2))).toBe(false)
  })
})

// ─── SIE-07 ─────────────────────────────────────────────

describe('SIE-07 · 20MiB 源大小门', () => {
  it('SIE-07 ① stat.size=20971521 → 精确超限错误句且不读不建目录；② 恰 20971520 正常落盘', async () => {
    const sid1 = freshSid()
    const source = '/remote/huge.png'
    const fake = makeFakeExecClient()
    fake.stat.mockResolvedValueOnce({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: 20971521
    })
    await expectExactRejection(
      presentImages({
        sessionId: sid1,
        workingDirectory: '/work',
        images: one(source),
        execClient: fake.client
      }),
      `images[0].path: ${source} is 20.0MB (20971521 bytes); the limit is 20.0MB (20971520 bytes)`
    )
    expect(fake.readBytes).not.toHaveBeenCalled()
    expect(fake.readImage).not.toHaveBeenCalled()
    expect(fake.readStream).not.toHaveBeenCalled()
    expect(existsSync(shownDir(sid1))).toBe(false)
    expect(h.recordSessionFiles).not.toHaveBeenCalled()

    const sid2 = freshSid()
    const display = Buffer.from('at-limit-png-display')
    fake.stat.mockResolvedValueOnce({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: 20971520
    })
    fake.readImage.mockResolvedValueOnce(
      makeReadImageResult({
        width: 2048,
        height: 1365,
        data: new Uint8Array(display)
      })
    )
    const [image] = await presentImages({
      sessionId: sid2,
      workingDirectory: '/work',
      images: one(source),
      execClient: fake.client
    })
    expect(image.bytes).toBe(display.length)
    expect(readFileSync(join(shownDir(sid2), image.file)).equals(display)).toBe(true)
  })
})

// ─── SIE-08 ─────────────────────────────────────────────

describe('SIE-08 · 不存在 / 非文件 / 批量标签', () => {
  it('SIE-08 ① realpath reject（isRemote 相对路径规范化）→ 精确 no such file: <resolved>', async () => {
    const fake = makeFakeExecClient()
    fake.realpath.mockRejectedValue(new Error('ENOENT'))
    await expectExactRejection(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: '/work',
        images: one('a/../missing.png', 'L'),
        execClient: fake.client,
        isRemote: true
      }),
      'L: no such file: /work/missing.png'
    )
    expect(fake.realpath).toHaveBeenCalledWith('/work/missing.png')
  })

  it('SIE-08 ② stat exists=false → no such file: <source>；③ exists=true, is_file=false → not a file: <source>', async () => {
    const source = '/remote/target.png'
    const fakeMissing = makeFakeExecClient()
    fakeMissing.stat.mockResolvedValue({
      exists: false,
      is_file: false,
      is_dir: false,
      is_symlink: false
    })
    await expectExactRejection(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: '/work',
        images: one(source, 'L2'),
        execClient: fakeMissing.client
      }),
      `L2: no such file: ${source}`
    )

    const fakeDir = makeFakeExecClient()
    fakeDir.stat.mockResolvedValue({
      exists: true,
      is_file: false,
      is_dir: true,
      is_symlink: false
    })
    await expectExactRejection(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: '/work',
        images: one(source, 'L3'),
        execClient: fakeDir.client
      }),
      `L3: not a file: ${source}`
    )
  })

  it('SIE-08 ④ 第 2 张出错 → 错误点名 images[1].path、整次 reject、recordSessionFiles 0 次', async () => {
    const fake = makeFakeExecClient(padded(pngHeader(8, 8), 4096))
    fake.stat.mockImplementation(async (p: string): Promise<FsStatResult> => {
      if (p === '/work/second.png') {
        return { exists: false, is_file: false, is_dir: false, is_symlink: false }
      }
      return {
        exists: true,
        is_file: true,
        is_dir: false,
        is_symlink: false,
        size: 4096
      }
    })
    await expect(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: '/work',
        images: [
          { path: '/work/first.png', label: 'images[0].path' },
          { path: '/work/second.png', label: 'images[1].path' }
        ],
        execClient: fake.client
      })
    ).rejects.toThrow(/^images\[1\]\.path: no such file: \/work\/second\.png$/)
    expect(h.recordSessionFiles).not.toHaveBeenCalled()
  })
})

// ─── SIE-09 ─────────────────────────────────────────────

describe('SIE-09 · 底层报错带 label 前缀且不重复', () => {
  it('SIE-09 ① stat reject EACCES；② readBytes reject sep frame broken → 均以 <label>: 开头且标签仅一次', async () => {
    const label = 'images[0].path'
    const source = '/remote/perm.png'
    const fake1 = makeFakeExecClient()
    fake1.stat.mockRejectedValue(new Error('EACCES: permission denied'))
    try {
      await presentImages({
        sessionId: freshSid(),
        workingDirectory: '/work',
        images: one(source, label),
        execClient: fake1.client
      })
      throw new Error('unreachable')
    } catch (err) {
      const msg = (err as Error).message
      expect(msg).toBe(`${label}: EACCES: permission denied`)
      expect(msg.startsWith(`${label}: `)).toBe(true)
      expect(msg.split(label).length - 1).toBe(1)
    }

    const fake2 = makeFakeExecClient()
    fake2.readBytes.mockRejectedValue(new Error('sep frame broken'))
    try {
      await presentImages({
        sessionId: freshSid(),
        workingDirectory: '/work',
        images: one(source, label),
        execClient: fake2.client
      })
      throw new Error('unreachable')
    } catch (err) {
      const msg = (err as Error).message
      expect(msg).toBe(`${label}: sep frame broken`)
      expect(msg.startsWith(`${label}: `)).toBe(true)
      expect(msg.split(label).length - 1).toBe(1)
    }
  })
})

// ─── SIE-10 / SIE-11 ────────────────────────────────────

describe('SIE-10 / SIE-11 · SVG / GIF 流式透传', () => {
  it('SIE-10 5MiB SVG（含 XML 声明）不规则分块透传：readImage 0 次、无宽高、磁盘逐字节一致且仅 1 文件', async () => {
    const sid = freshSid()
    const source = '/remote/big.svg'
    const prefix = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg">',
      'utf8'
    )
    const total = 5 * 1024 * 1024
    const svg = padded(prefix, total)
    const fake = makeFakeExecClient(svg)
    fake.stat.mockResolvedValue({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: total
    })
    const chunkSizes = [777, 131071, 4097, 262144, 3, 65537]
    fake.readStream.mockImplementation((_p: string): AsyncIterable<Uint8Array> => {
      let offset = 0
      let idx = 0
      return (async function* () {
        while (offset < svg.length) {
          const n = chunkSizes[idx++ % chunkSizes.length]
          const slice = svg.subarray(offset, Math.min(svg.length, offset + n))
          offset += slice.length
          yield new Uint8Array(slice)
        }
      })()
    })

    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one(source),
      execClient: fake.client
    })

    expect(fake.readImage).not.toHaveBeenCalled()
    expect(fake.readStream).toHaveBeenCalledTimes(1)
    expect(fake.readStream.mock.calls[0][0]).toBe(source)
    expect(image).toStrictEqual({
      file: `${sha(svg)}.svg`,
      source,
      mimeType: 'image/svg+xml',
      bytes: total
    })
    expect(image).not.toHaveProperty('width')
    expect(image).not.toHaveProperty('height')
    expect(image).not.toHaveProperty('original')
    const files = readdirSync(shownDir(sid))
    expect(files).toStrictEqual([image.file])
    expect(readFileSync(join(shownDir(sid), files[0])).equals(svg)).toBe(true)
  })

  it('SIE-11 GIF89a 640×480 超 4MiB 分多块流式透传：.gif / image/gif / 640×480、无 original', async () => {
    const sid = freshSid()
    const source = '/remote/anim.gif'
    const total = 4 * 1024 * 1024 + 123
    const gif = padded(gifHeader(640, 480), total)
    const fake = makeFakeExecClient(gif)
    fake.readStream.mockImplementation(
      (_p: string): AsyncIterable<Uint8Array> =>
        (async function* () {
          let offset = 0
          const steps = [33333, 900001, 65536, 1234567]
          let i = 0
          while (offset < gif.length) {
            const n = steps[i++ % steps.length]
            const slice = gif.subarray(offset, Math.min(gif.length, offset + n))
            offset += slice.length
            yield new Uint8Array(slice)
          }
        })()
    )

    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one(source),
      execClient: fake.client
    })
    expect(fake.readStream).toHaveBeenCalledWith(source)
    expect(fake.readImage).not.toHaveBeenCalled()
    expect(image).toStrictEqual({
      file: `${sha(gif)}.gif`,
      source,
      mimeType: 'image/gif',
      width: 640,
      height: 480,
      bytes: total
    })
    expect(image).not.toHaveProperty('original')
    expect(readFileSync(join(shownDir(sid), image.file)).equals(gif)).toBe(true)
  })
})

// ─── SIE-12 / SIE-13 ────────────────────────────────────

describe('SIE-12 / SIE-13 · 流式 20MiB 累计边界', () => {
  it('SIE-12 stat.size 骗小、流累计超限 → 精确报错、next 恰 2 次、return ≥1 次、未读第 3 块、不落盘不登记', async () => {
    const sid = freshSid()
    const source = '/remote/lying.svg'
    const maxBytes = 20 * 1024 * 1024
    const head = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    const fake = makeFakeExecClient(padded(head, 4096))
    fake.stat.mockResolvedValue({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: 4096
    })

    let nextCalls = 0
    const nextSpy = vi.fn(async (): Promise<IteratorResult<Uint8Array>> => {
      nextCalls += 1
      if (nextCalls === 1) return { done: false, value: new Uint8Array(maxBytes - 512) }
      if (nextCalls === 2) return { done: false, value: new Uint8Array(1024) }
      // 第 3 块哨兵：绝不应被消费
      return { done: false, value: new Uint8Array([1, 2, 3, 4]) }
    })
    const returnSpy = vi.fn(
      async (): Promise<IteratorResult<Uint8Array>> => ({
        done: true,
        value: undefined
      })
    )
    const customIterable: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return { next: nextSpy, return: returnSpy }
      }
    }
    fake.readStream.mockReturnValue(customIterable)

    await expectExactRejection(
      presentImages({
        sessionId: sid,
        workingDirectory: '/work',
        images: one(source, 'S12'),
        execClient: fake.client
      }),
      `S12: ${source} exceeds limit 20.0MB (20971520 bytes)`
    )
    expect(nextSpy).toHaveBeenCalledTimes(2)
    expect(nextCalls).toBe(2)
    expect(returnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(existsSync(shownDir(sid))).toBe(false)
    expect(h.recordSessionFiles).not.toHaveBeenCalled()
    expect(fake.readImage).not.toHaveBeenCalled()
  })

  it('SIE-13 流累计恰好等于 20971520 字节 → 不抛（> 边界）并完整落盘', async () => {
    const sid = freshSid()
    const source = '/remote/exact20m.svg'
    const maxBytes = 20 * 1024 * 1024
    const head = Buffer.from(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'utf8'
    )
    const full = padded(head, maxBytes)
    const fake = makeFakeExecClient(full)
    fake.stat.mockResolvedValue({
      exists: true,
      is_file: true,
      is_dir: false,
      is_symlink: false,
      size: maxBytes
    })
    fake.readStream.mockImplementation(
      (_p: string): AsyncIterable<Uint8Array> =>
        (async function* () {
          // 不规则切成 3 块，合计恰好 maxBytes
          const sizes = [maxBytes - 4096 - 12345, 4096 + 12345 - 1, 1]
          let offset = 0
          for (const n of sizes) {
            yield new Uint8Array(full.subarray(offset, offset + n))
            offset += n
          }
          expect(offset).toBe(maxBytes)
        })()
    )

    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one(source),
      execClient: fake.client
    })
    expect(fake.readImage).not.toHaveBeenCalled()
    expect(image.bytes).toBe(maxBytes)
    expect(readdirSync(shownDir(sid))).toStrictEqual([image.file])
    expect(readFileSync(join(shownDir(sid), image.file)).equals(full)).toBe(true)
  })
})

// ─── SIE-14 ─────────────────────────────────────────────

describe('SIE-14 · getDefaultExecClient 回落', () => {
  it('SIE-14 不传 execClient → 调用 getDefaultExecClient() 并正常完成展示快照', async () => {
    const sid = freshSid()
    const bytes = padded(pngHeader(48, 24), 1024)
    const fake = makeFakeExecClient(bytes)
    fake.readImage.mockResolvedValue(
      makeReadImageResult({
        width: 48,
        height: 24,
        reencoded: false,
        resized: false,
        data: new Uint8Array(bytes)
      })
    )
    h.getDefaultExecClient.mockResolvedValueOnce(fake.client)

    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/work',
      images: one('/work/fallback.png')
    })

    expect(h.getDefaultExecClient).toHaveBeenCalledTimes(1)
    expect(fake.readImage).toHaveBeenCalledTimes(1)
    expect(image.file).toBe(`${sha(bytes)}.png`)
    expect(readFileSync(join(shownDir(sid), image.file)).equals(bytes)).toBe(true)
  })
})
