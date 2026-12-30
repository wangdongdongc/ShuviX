/**
 * 摆给用户看的图的快照（services/shownImages.ts，2026-11-01，docs/show-image-design.md §4）—— `show_image` 与带图
 * 提议共用：按文件头认格式、快照进 `<userData>/shown/<会话 id>/`（内容寻址）、大位图另存展示副本、分支拷贝、删会话清理。
 *
 * 真 utils/paths（userData 指到临时目录），图片读取经假 ExecClient（缺省 getDefaultExecClient 回落到读本机夹具文件的假实现）。
 *
 *   SN-1  sniffShownImageFormat：位图签名；SVG = BOM / 空白 / XML 声明 / 处理指令 / 注释 / doctype（含内部子集）之后
 *         第一个元素是 <svg；HTML、别的根元素、没写完的注释 / doctype / 子集 / PI、超过嗅探窗口的长注释 → undefined
 *   SN-2  正常路径：相对工作目录的 40×24 PNG → file = sha256 + .png、source = realpath、MIME、宽高、bytes，没有
 *         original；快照落在 shown/<sid>/<file>，字节一致
 *   SN-3  按内容认格式：叫 pic.jpg 的 PNG → .png；叫 x.png 的文本、空文件 → 「is not a PNG, JPEG, GIF, WebP or SVG image」
 *   SN-4  不存在 / 断掉的符号链接 → no such file（解析后的绝对路径）；目录 → not a file
 *   SN-5  大小上限：20971521 字节 → 原样的错误句（带两个字节数），不建快照目录、不读文件；恰 20971520 字节过了大小关、
 *         败在格式关
 *   SN-6  [合法, 不存在] → 错误点名 images[1].path
 *   SN-7  不安全的会话 id → This session cannot show images.，shown 下什么都不建
 *   SN-8  去重：一次调用里同一内容两条路径 → 同一个 file、盘上一份；再调一次不重写；别的会话各存一份
 *   SN-9  符号链接 → source 是目标的 realpath
 *   SN-10 展示快照：位图走 execClient.readImage（maxEdge 2048 / maxBytes 4MiB）落单份快照无 original；passthrough 按内容认格式；GIF/SVG 走 readStream 不调 readImage
 *   SN-11 shownImageFilePath：合法 → <userData>/shown/<sid>/<file>；不安全的 id、坏名字 → undefined
 *   SN-12 shownImagePathOfRef：shown:<合法> → 路径；shown:../x.png、普通路径、合法引用 + 不安全 id → undefined
 *   SN-13 removeShownImages：只删 shown/<sid>；目录不在 no-op；''、'..'、'a/b' 什么都不删；rmSync 抛错也不抛
 *   SN-14 copyShownImages：同名逐字节拷过去、源不动；源目录不在 → 不建目标；不安全 id no-op；已有目标目录 → 合并
 *   TL-82…87 摆出来的图登记进文件库（docs/file-library-timeline-tests.md §7.1）：展示快照的路径 + 源文件名；
 *         失败的调用、不安全的会话 id 不登记；登记抛错不影响展示
 */
import { createHash } from 'crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecClient, FsReadImageResult, FsStatResult } from '@shuvix/exec-client'
import { parseImagePixelSize } from '@shuvix/agent-runtime'

const h = vi.hoisted(() => ({
  userData: '',
  warn: vi.fn(),
  /** nativeImage.createFromBuffer 的桩（SN-15 按用例换） */
  createFromBuffer: vi.fn(),
  /** fs.rmSync 的替身（缺省走真的；SN-13 让它抛） */
  rmSync: null as null | ((...args: unknown[]) => void),
  /** fs/promises.readFile 的调用记录（SN-5：超限的文件不读） */
  readPaths: [] as string[],
  /** services/fileLibrary 的 recordSessionFiles（摆出来的图登记进文件库；TL-82…87） */
  recordSessionFiles: vi.fn(),
  /** 本机假 ExecClient（每个用例 beforeEach 重建），getDefaultExecClient 回落到这里 */
  defaultExecClient: null as unknown as ExecClient
}))

// 文件库整个顶掉：这里只看「登记了什么」，不让用例去加载真的库模块
vi.mock('../fileLibrary', () => ({
  recordSessionFiles: (...args: unknown[]) => h.recordSessionFiles(...args)
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, isPackaged: false, getAppPath: () => '/' },
  nativeImage: { createFromBuffer: (bytes: Buffer) => h.createFromBuffer(bytes) }
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: async () => h.defaultExecClient,
  isExternalDefaultExecd: () => false
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: h.warn, error: vi.fn(), debug: vi.fn() })
}))

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>()
  const rm = ((...args: Parameters<typeof real.rmSync>) =>
    h.rmSync ? h.rmSync(...args) : real.rmSync(...args)) as typeof real.rmSync
  return { ...real, default: { ...real, rmSync: rm }, rmSync: rm }
})

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>()
  const readFile = ((path: unknown, ...rest: unknown[]) => {
    h.readPaths.push(String(path))
    return (real.readFile as (...a: unknown[]) => Promise<Buffer>)(path, ...rest)
  }) as typeof real.readFile
  return { ...real, default: { ...real, readFile }, readFile }
})

import {
  DISPLAY_MAX_BYTES,
  copyShownImages,
  presentImages,
  removeShownImages,
  shownImageFilePath,
  shownImagePathOfRef,
  sniffShownImageFormat
} from '../shownImages'

// ─── 夹具 ───────────────────────────────────────────────

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shuvix-shown-')))
h.userData = join(root, 'userData')
const WD = join(root, 'wd')
const SHOWN = join(h.userData, 'shown')
const shownDir = (sid: string): string => join(SHOWN, sid)

let seq = 0
/** 每个用例自己的会话 id（互不干扰） */
const freshSid = (): string => `sess-${++seq}`

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  mkdirSync(WD, { recursive: true })
  h.warn.mockClear()
  h.createFromBuffer.mockReset()
  h.rmSync = null
  h.readPaths.length = 0
  h.recordSessionFiles.mockReset()
  h.defaultExecClient = makeFsExecClient().client
})

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

/** PNG：签名 + IHDR（宽高大端 uint32 在 16 / 20） */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'ascii')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

/** GIF：'GIF89a' + 宽高小端 uint16 */
function gifHeader(width: number, height: number, magic = 'GIF89a'): Buffer {
  const b = Buffer.alloc(10)
  b.write(magic, 0, 'ascii')
  b.writeUInt16LE(width, 6)
  b.writeUInt16LE(height, 8)
  return b
}

/** JPEG：FFD8 + APP0 + SOF0 */
function jpegHeader(width: number, height: number): Buffer {
  const parts: number[] = [0xff, 0xd8, 0xff, 0xe0, 0x00, 16]
  for (let i = 0; i < 14; i++) parts.push(0)
  parts.push(0xff, 0xc0, 0x00, 0x11, 0x08)
  parts.push((height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff)
  for (let i = 0; i < 6; i++) parts.push(0)
  return Buffer.from(parts)
}

/** WebP VP8X：宽高 -1 存 24 位小端 */
function webpHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(30)
  b.write('RIFF', 0, 'ascii')
  b.write('WEBP', 8, 'ascii')
  b.write('VP8X', 12, 'ascii')
  b.writeUIntLE(width - 1, 24, 3)
  b.writeUIntLE(height - 1, 27, 3)
  return b
}

/** 头 + 补零到 total 字节（真实字节，头要能解析） */
const padded = (head: Buffer, total: number): Buffer =>
  Buffer.concat([head, Buffer.alloc(total - head.length)])

/** 在工作目录里写一个文件，交回绝对路径 */
function put(name: string, bytes: Buffer | string): string {
  const path = join(WD, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, bytes)
  return path
}

const one = (path: string, label = 'images[0].path'): Array<{ path: string; label: string }> => [
  { path, label }
]

/** 直接读本机夹具文件喂给 presentImages 的假 ExecClient（默认经 getDefaultExecClient 注入） */
function makeFsExecClient(): {
  client: ExecClient
  readBytes: ReturnType<typeof vi.fn>
  readStream: ReturnType<typeof vi.fn>
  readImage: ReturnType<typeof vi.fn>
} {
  const readBytes = vi.fn(async (p: string, offset: number, length: number) => {
    const buf = await readFilePromise(p)
    const slice = buf.subarray(offset, offset + length)
    return {
      bytes_read: slice.length,
      total_size: buf.length,
      eof: offset + length >= buf.length,
      data: new Uint8Array(slice)
    }
  })
  const readStream = vi.fn((p: string) =>
    (async function* () {
      const buf = await readFilePromise(p)
      for (let i = 0; i < buf.length; i += 65536) {
        const c = buf.subarray(i, i + 65536)
        yield new Uint8Array(c)
      }
    })()
  )
  const readImage = vi.fn(async (p: string): Promise<FsReadImageResult> => {
    const buf = await readFilePromise(p)
    const format =
      sniffShownImageFormat(buf) === 'jpg'
        ? 'JPEG'
        : sniffShownImageFormat(buf) === 'webp'
          ? 'WEBP'
          : 'PNG'
    const size = parseImagePixelSize(buf) ?? { width: 0, height: 0 }
    return {
      mime_type: format === 'JPEG' ? 'image/jpeg' : format === 'WEBP' ? 'image/webp' : 'image/png',
      format,
      original_width: size.width,
      original_height: size.height,
      width: size.width,
      height: size.height,
      original_bytes: buf.length,
      bytes: buf.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      data: new Uint8Array(buf)
    }
  })
  const client = {
    realpath: (p: string) => realpathPromise(p),
    stat: async (p: string): Promise<FsStatResult> => {
      try {
        const st = await statPromise(p)
        return {
          exists: true,
          is_file: st.isFile(),
          is_dir: st.isDirectory(),
          is_symlink: false,
          size: st.size
        }
      } catch {
        return { exists: false, is_file: false, is_dir: false, is_symlink: false }
      }
    },
    readBytes,
    readStream,
    readImage
  } as unknown as ExecClient
  return { client, readBytes, readStream, readImage }
}

import {
  readFile as readFilePromise,
  realpath as realpathPromise,
  stat as statPromise
} from 'node:fs/promises'

// ─── SN-1 ───────────────────────────────────────────────

describe('SN-1 · sniffShownImageFormat', () => {
  const t = (s: string): Buffer => Buffer.from(s, 'utf8')

  it.each<[string, Buffer, string]>([
    ['PNG 签名', pngHeader(1, 1), 'png'],
    ['PNG 签名恰 8 字节', pngHeader(1, 1).subarray(0, 8), 'png'],
    ['FF D8 FF', Buffer.from([0xff, 0xd8, 0xff]), 'jpg'],
    ['JPEG 头', jpegHeader(4, 4), 'jpg'],
    ['GIF87a', gifHeader(1, 1, 'GIF87a'), 'gif'],
    ['GIF89a', gifHeader(1, 1, 'GIF89a'), 'gif'],
    ['RIFF....WEBP', webpHeader(2, 2), 'webp']
  ])('SN-1 位图：%s → %s', (_label, bytes, format) => {
    expect(sniffShownImageFormat(bytes)).toBe(format)
  })

  it.each<[string, string]>([
    ['<svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['大写 <SVG', '<SVG xmlns="http://www.w3.org/2000/svg"/>'],
    ['BOM + 空白 + <svg', '﻿  \n\t<svg/>'],
    ['XML 声明 + 换行', '<?xml version="1.0"?>\n<svg/>'],
    ['声明 + 注释', '<?xml?><!-- c --><svg/>'],
    ['声明 + 样式表 PI', '<?xml?><?xml-stylesheet href="a.css"?><svg/>'],
    [
      'SVG 1.1 doctype',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg/>'
    ],
    ['带内部子集的 doctype', '<!DOCTYPE svg [ <!ENTITY a "b"> ]><svg/>']
  ])("SN-1 SVG：%s → 'svg'", (_label, text) => {
    expect(sniffShownImageFormat(t(text))).toBe('svg')
  })

  it.each<[string, Buffer]>([
    ['空', Buffer.alloc(0)],
    ['纯文本', t('hello world')],
    ['%PDF', t('%PDF-1.4\n')],
    ['RIFF....WAVE', Buffer.concat([t('RIFF'), Buffer.alloc(4), t('WAVEfmt ')])],
    ['GIF88a', gifHeader(1, 1, 'GIF88a')],
    ['BM', t('BM\0\0\0\0\0\0\0\0')],
    ['短于 8 字节的 PNG 签名', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])],
    ['<!doctype html><svg>', t('<!doctype html><svg></svg>')],
    ['<!doctype html><html><body><svg>', t('<!doctype html><html><body><svg></svg>')],
    ['<?xml?><html><svg>', t('<?xml?><html><svg></svg></html>')],
    ['<html><svg>', t('<html><svg></svg></html>')],
    ['<?xml?><feed>', t('<?xml?><feed></feed>')],
    ['没写完的注释', t('<!-- x <svg/>')],
    ['没写完的 doctype', t('<!DOCTYPE svg <svg/')],
    ['没写完的内部子集', t('<!DOCTYPE svg [ <!ENTITY a "b"> <svg/>')],
    ['没写完的 PI', t('<?xml <svg/>')],
    ['超过嗅探窗口的长注释', t(`<!-- ${'x'.repeat(4096)} --><svg/>`)]
  ])('SN-1 %s → undefined', (_label, bytes) => {
    expect(sniffShownImageFormat(bytes)).toBeUndefined()
  })
})

// ─── SN-2 / SN-3 ────────────────────────────────────────

describe('SN-2 · 正常路径', () => {
  it('SN-2 相对工作目录的 40×24 PNG：内容寻址的文件名、realpath、MIME、宽高、bytes；快照字节一致', async () => {
    const sid = freshSid()
    const bytes = pngHeader(40, 24)
    const abs = put('sn2/chart.png', bytes)
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: one('sn2/chart.png')
    })
    expect(image).toStrictEqual({
      file: `${sha(bytes)}.png`,
      source: realpathSync(abs),
      mimeType: 'image/png',
      width: 40,
      height: 24,
      bytes: bytes.length
    })
    expect(image).not.toHaveProperty('original')
    const snapshot = join(shownDir(sid), image.file)
    expect(readFileSync(snapshot).equals(bytes)).toBe(true)
  })
})

describe('SN-3 · 按内容认格式', () => {
  it('SN-3 叫 pic.jpg 的 PNG → .png / image/png', async () => {
    const sid = freshSid()
    put('sn3/pic.jpg', pngHeader(8, 8))
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: one('sn3/pic.jpg')
    })
    expect(image.file.endsWith('.png')).toBe(true)
    expect(image.mimeType).toBe('image/png')
  })

  it.each<[string, string, Buffer | string]>([
    ['叫 x.png 的文本', 'sn3/x.png', 'just some text'],
    ['空文件', 'sn3/empty.png', '']
  ])('SN-3 %s → 不是能摆的图', async (_label, name, content) => {
    const abs = put(name, content)
    await expect(
      presentImages({ sessionId: freshSid(), workingDirectory: WD, images: one(name) })
    ).rejects.toThrow(`images[0].path: ${abs} is not a PNG, JPEG, GIF, WebP or SVG image`)
  })
})

// ─── SN-4 / SN-5 / SN-6 / SN-7 ──────────────────────────

describe('SN-4 · 不存在 / 不是文件', () => {
  it('SN-4 不存在 → no such file: <解析后的绝对路径>', async () => {
    await expect(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: WD,
        images: one('sn4/missing.png', 'L')
      })
    ).rejects.toThrow(`L: no such file: ${join(WD, 'sn4/missing.png')}`)
  })

  it('SN-4 断掉的符号链接 → 同一句', async () => {
    mkdirSync(join(WD, 'sn4'), { recursive: true })
    const link = join(WD, 'sn4', 'broken.png')
    symlinkSync(join(WD, 'sn4', 'nowhere.png'), link)
    await expect(
      presentImages({ sessionId: freshSid(), workingDirectory: WD, images: one(link, 'L') })
    ).rejects.toThrow(`L: no such file: ${link}`)
  })

  it('SN-4 目录 → not a file', async () => {
    const dir = join(WD, 'sn4', 'adir')
    mkdirSync(dir, { recursive: true })
    await expect(
      presentImages({ sessionId: freshSid(), workingDirectory: WD, images: one(dir, 'L') })
    ).rejects.toThrow(`L: not a file: ${dir}`)
  })
})

describe('SN-5 · 大小上限', () => {
  it('SN-5 20971521 字节 → 原样的错误句；不建快照目录、不读文件', async () => {
    const sid = freshSid()
    const abs = put('sn5/huge.png', '')
    truncateSync(abs, 20971521)
    await expect(
      presentImages({ sessionId: sid, workingDirectory: WD, images: one(abs) })
    ).rejects.toThrow(
      new Error(
        `images[0].path: ${abs} is 20.0MB (20971521 bytes); the limit is 20.0MB (20971520 bytes)`
      )
    )
    expect(existsSync(shownDir(sid))).toBe(false)
    expect(h.readPaths).not.toContain(abs)
  })

  it('SN-5 恰 20971520 字节（全零）→ 过了大小关，败在格式关', async () => {
    const abs = put('sn5/at.png', '')
    truncateSync(abs, 20971520)
    await expect(
      presentImages({ sessionId: freshSid(), workingDirectory: WD, images: one(abs) })
    ).rejects.toThrow(`${abs} is not a PNG, JPEG, GIF, WebP or SVG image`)
  })
})

describe('SN-6 · 一张有问题整次失败', () => {
  it('SN-6 [合法, 不存在] → 错误点名 images[1].path', async () => {
    put('sn6/ok.png', pngHeader(4, 4))
    await expect(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: WD,
        images: [
          { path: 'sn6/ok.png', label: 'images[0].path' },
          { path: 'sn6/missing.png', label: 'images[1].path' }
        ]
      })
    ).rejects.toThrow(/^images\[1\]\.path: no such file: /)
  })
})

describe('SN-7 · 不安全的会话 id', () => {
  it.each(['', '..', 'a/b', 'a..b'])('SN-7 %o → This session cannot show images.', async (sid) => {
    put('sn7/ok.png', pngHeader(4, 4))
    const before = existsSync(SHOWN) ? readdirSync(SHOWN).sort() : []
    await expect(
      presentImages({ sessionId: sid, workingDirectory: WD, images: one('sn7/ok.png') })
    ).rejects.toThrow('This session cannot show images.')
    const after = existsSync(SHOWN) ? readdirSync(SHOWN).sort() : []
    expect(after).toStrictEqual(before)
    expect(existsSync(join(h.userData, 'a'))).toBe(false)
  })
})

// ─── SN-8 / SN-9 ────────────────────────────────────────

describe('SN-8 · 去重', () => {
  it('SN-8 一次调用里同一内容两条路径 → 同一个 file、盘上一份；再调一次不重写；别的会话各存一份', async () => {
    const sid = freshSid()
    const bytes = pngHeader(12, 12)
    put('sn8/a.png', bytes)
    put('sn8/b.png', bytes)
    const images = await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: [
        { path: 'sn8/a.png', label: 'images[0].path' },
        { path: 'sn8/b.png', label: 'images[1].path' }
      ]
    })
    expect(images).toHaveLength(2)
    expect(images[0].file).toBe(images[1].file)
    expect(images[0].source).not.toBe(images[1].source)
    expect(readdirSync(shownDir(sid))).toStrictEqual([images[0].file])

    // 把快照的 mtime 往回拨：再快照同一内容不该重写它
    const snapshot = join(shownDir(sid), images[0].file)
    const past = new Date('2020-01-01T00:00:00Z')
    utimesSync(snapshot, past, past)
    await presentImages({ sessionId: sid, workingDirectory: WD, images: one('sn8/a.png') })
    expect(statSync(snapshot).mtimeMs).toBe(past.getTime())

    const other = freshSid()
    const [copy] = await presentImages({
      sessionId: other,
      workingDirectory: WD,
      images: one('sn8/a.png')
    })
    expect(copy.file).toBe(images[0].file)
    expect(existsSync(join(shownDir(other), copy.file))).toBe(true)
  })
})

describe('SN-9 · 符号链接', () => {
  it('SN-9 source 是目标的 realpath', async () => {
    const target = put('sn9/real.png', pngHeader(6, 6))
    const link = join(WD, 'sn9', 'link.png')
    symlinkSync(target, link)
    const [image] = await presentImages({
      sessionId: freshSid(),
      workingDirectory: WD,
      images: one('sn9/link.png')
    })
    expect(image.source).toBe(realpathSync(target))
  })
})

// ─── SN-10 ──────────────────────────────────────────────

describe('SN-10 · 展示快照（执行面 readImage 缩图 + 单份落盘）', () => {
  it('SN-10a 位图调 execClient.readImage（maxEdge 2048 / maxBytes 4MiB / preservePng）并用其返回字节落单份快照，无 original、不 readStream 全图', async () => {
    const sid = freshSid()
    const display = Buffer.from('display-png-bytes')
    put('sn10/wide.png', padded(pngHeader(4000, 2000), 5 * 1024 * 1024))
    const local = makeFsExecClient()
    local.readImage.mockResolvedValueOnce({
      mime_type: 'image/png',
      format: 'PNG',
      original_width: 4000,
      original_height: 2000,
      width: 2048,
      height: 1024,
      original_bytes: 5 * 1024 * 1024,
      bytes: display.length,
      resized: true,
      reencoded: true,
      full_page_capped: false,
      data: new Uint8Array(display)
    })
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: one('sn10/wide.png'),
      execClient: local.client
    })
    expect(local.readImage).toHaveBeenCalledTimes(1)
    expect(local.readImage.mock.calls[0][1]).toStrictEqual({
      maxEdge: 2048,
      maxBytes: DISPLAY_MAX_BYTES,
      minTokenSavingRatio: 0,
      preservePng: true,
      maxOriginalBytes: SHOW_IMAGE_MAX
    })
    expect(local.readStream).not.toHaveBeenCalled()
    expect(image).toStrictEqual({
      file: `${sha(display)}.png`,
      source: realpathSync(join(WD, 'sn10/wide.png')),
      mimeType: 'image/png',
      width: 2048,
      height: 1024,
      bytes: display.length
    })
    expect(image).not.toHaveProperty('original')
    expect(readdirSync(shownDir(sid))).toStrictEqual([image.file])
    expect(readFileSync(join(shownDir(sid), image.file)).equals(display)).toBe(true)
  })

  it('SN-10b WebP 重编码返回 JPEG → file 为 .jpg / image/jpeg，preservePng=false；passthrough 的 pic.jpg 按内容存 .png', async () => {
    const jpegOut = Buffer.from('jpeg-display')
    const local = makeFsExecClient()
    local.readImage.mockResolvedValueOnce({
      mime_type: 'image/jpeg',
      format: 'JPEG',
      width: 2048,
      height: 7,
      original_bytes: 100,
      bytes: jpegOut.length,
      resized: true,
      reencoded: true,
      full_page_capped: false,
      data: new Uint8Array(jpegOut)
    })
    put('sn10/wide.webp', webpHeader(3000, 10))
    const [webp] = await presentImages({
      sessionId: freshSid(),
      workingDirectory: WD,
      images: one('sn10/wide.webp'),
      execClient: local.client
    })
    expect(local.readImage.mock.calls[0][1].preservePng).toBe(false)
    expect(webp.file).toBe(`${sha(jpegOut)}.jpg`)
    expect(webp.mimeType).toBe('image/jpeg')

    const pngInJpg = pngHeader(8, 8)
    put('sn10/alias.jpg', pngInJpg)
    const local2 = makeFsExecClient()
    local2.readImage.mockResolvedValueOnce({
      mime_type: 'image/jpeg',
      format: 'JPEG',
      width: 8,
      height: 8,
      original_bytes: pngInJpg.length,
      bytes: pngInJpg.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      data: new Uint8Array(pngInJpg)
    })
    const [passthrough] = await presentImages({
      sessionId: freshSid(),
      workingDirectory: WD,
      images: one('sn10/alias.jpg'),
      execClient: local2.client
    })
    expect(passthrough.file).toBe(`${sha(pngInJpg)}.png`)
    expect(passthrough.mimeType).toBe('image/png')
  })

  it('SN-10e GIF / SVG 走 readStream 原样透传、不调 readImage；SVG 无宽高，GIF 保留尺寸', async () => {
    const gif = gifHeader(4000, 4000)
    const svgText = `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${'x'.repeat(100)} --></svg>`
    put('sn10/big.gif', gif)
    put('sn10/vec.svg', svgText)
    const local = makeFsExecClient()
    const [g, s] = await presentImages({
      sessionId: freshSid(),
      workingDirectory: WD,
      images: [
        { path: 'sn10/big.gif', label: 'images[0].path' },
        { path: 'sn10/vec.svg', label: 'images[1].path' }
      ],
      execClient: local.client
    })
    expect(local.readImage).not.toHaveBeenCalled()
    expect(local.readStream).toHaveBeenCalledTimes(2)
    expect(g).toMatchObject({
      file: `${sha(Buffer.from(gif))}.gif`,
      mimeType: 'image/gif',
      width: 4000,
      height: 4000
    })
    expect(s).toMatchObject({ file: `${sha(Buffer.from(svgText))}.svg`, mimeType: 'image/svg+xml' })
    expect(s).not.toHaveProperty('width')
    expect(s).not.toHaveProperty('height')
  })
})

const SHOW_IMAGE_MAX = 20 * 1024 * 1024

// ─── SN-11 / SN-12 ──────────────────────────────────────

const VALID = `${'ab'.repeat(32)}.png`

describe('SN-11 · shownImageFilePath', () => {
  it('SN-11 合法 → <userData>/shown/<sid>/<file>', () => {
    expect(shownImageFilePath('s1', VALID)).toBe(join(h.userData, 'shown', 's1', VALID))
  })

  it.each<[string, string, string]>([
    ['空 id', '', VALID],
    ['.. id', '..', VALID],
    ['带 / 的 id', 'a/b', VALID],
    ['坏名字', 's1', 'chart.png'],
    ['带路径的名字', 's1', `../${VALID}`],
    ['大写十六进制', 's1', VALID.toUpperCase().replace('.PNG', '.png')]
  ])('SN-11 %s → undefined', (_label, sid, file) => {
    expect(shownImageFilePath(sid, file)).toBeUndefined()
  })
})

describe('SN-12 · shownImagePathOfRef', () => {
  it('SN-12 shown:<合法> → 快照路径', () => {
    expect(shownImagePathOfRef('s1', `shown:${VALID}`)).toBe(join(SHOWN, 's1', VALID))
  })

  it.each<[string, string, string]>([
    ['shown:../x.png', 's1', 'shown:../x.png'],
    ['普通路径', 's1', 'a.png'],
    ['普通绝对路径', 's1', join(SHOWN, 's1', VALID)],
    ['合法引用 + 不安全 id', '..', `shown:${VALID}`],
    ['合法引用 + 空 id', '', `shown:${VALID}`]
  ])('SN-12 %s → undefined', (_label, sid, path) => {
    expect(shownImagePathOfRef(sid, path)).toBeUndefined()
  })
})

// ─── SN-13 / SN-14 ──────────────────────────────────────

describe('SN-13 · removeShownImages', () => {
  it('SN-13 只删 shown/<sid>：别的会话与 shown 本身还在', () => {
    mkdirSync(shownDir('rmS'), { recursive: true })
    writeFileSync(join(shownDir('rmS'), VALID), 'x')
    mkdirSync(shownDir('rmT'), { recursive: true })
    writeFileSync(join(shownDir('rmT'), VALID), 'y')
    removeShownImages('rmS')
    expect(existsSync(shownDir('rmS'))).toBe(false)
    expect(readFileSync(join(shownDir('rmT'), VALID), 'utf8')).toBe('y')
    expect(existsSync(SHOWN)).toBe(true)
  })

  it('SN-13 目录不在 → no-op', () => {
    expect(() => removeShownImages('never-had-images')).not.toThrow()
  })

  it.each(['', '..', 'a/b'])('SN-13 %o → 什么都不删（shown 与 userData 下的哨兵都在）', (sid) => {
    mkdirSync(join(SHOWN, 'a', 'b'), { recursive: true })
    writeFileSync(join(SHOWN, 'sentinel'), 's')
    writeFileSync(join(SHOWN, 'a', 'b', 'sentinel'), 's')
    writeFileSync(join(h.userData, 'sentinel'), 'u')
    removeShownImages(sid)
    expect(existsSync(join(SHOWN, 'sentinel'))).toBe(true)
    expect(existsSync(join(SHOWN, 'a', 'b', 'sentinel'))).toBe(true)
    expect(existsSync(join(h.userData, 'sentinel'))).toBe(true)
  })

  it('SN-13 rmSync 抛错也不抛', () => {
    mkdirSync(shownDir('rmBoom'), { recursive: true })
    h.rmSync = () => {
      throw new Error('EBUSY')
    }
    expect(() => removeShownImages('rmBoom')).not.toThrow()
    expect(existsSync(shownDir('rmBoom'))).toBe(true)
  })
})

describe('SN-14 · copyShownImages', () => {
  const OTHER = `${'cd'.repeat(32)}.jpg`

  it('SN-14 同名逐字节拷过去，源不动', () => {
    mkdirSync(shownDir('cpS'), { recursive: true })
    writeFileSync(join(shownDir('cpS'), VALID), Buffer.from([1, 2, 3]))
    writeFileSync(join(shownDir('cpS'), OTHER), Buffer.from([4, 5]))
    copyShownImages('cpS', 'cpF')
    expect(readdirSync(shownDir('cpF')).sort()).toStrictEqual([VALID, OTHER].sort())
    expect(readFileSync(join(shownDir('cpF'), VALID)).equals(Buffer.from([1, 2, 3]))).toBe(true)
    expect(readFileSync(join(shownDir('cpF'), OTHER)).equals(Buffer.from([4, 5]))).toBe(true)
    expect(readdirSync(shownDir('cpS')).sort()).toStrictEqual([VALID, OTHER].sort())
  })

  it('SN-14 源目录不在 → 不建目标', () => {
    copyShownImages('cpNone', 'cpNoneF')
    expect(existsSync(shownDir('cpNoneF'))).toBe(false)
  })

  it.each<[string, string]>([
    ['..', 'cpX'],
    ['cpS2', '..'],
    ['cpS2', ''],
    ['', 'cpX']
  ])('SN-14 不安全的 id（%o → %o）→ no-op', (from, to) => {
    mkdirSync(shownDir('cpS2'), { recursive: true })
    writeFileSync(join(shownDir('cpS2'), VALID), 'x')
    const before = readdirSync(SHOWN).sort()
    copyShownImages(from, to)
    expect(readdirSync(SHOWN).sort()).toStrictEqual(before)
    expect(existsSync(join(SHOWN, VALID))).toBe(false)
  })

  it('SN-14 已有目标目录 → 合并', () => {
    mkdirSync(shownDir('cpM'), { recursive: true })
    writeFileSync(join(shownDir('cpM'), VALID), 'src')
    mkdirSync(shownDir('cpMF'), { recursive: true })
    writeFileSync(join(shownDir('cpMF'), OTHER), 'existing')
    copyShownImages('cpM', 'cpMF')
    expect(readdirSync(shownDir('cpMF')).sort()).toStrictEqual([VALID, OTHER].sort())
    expect(readFileSync(join(shownDir('cpMF'), OTHER), 'utf8')).toBe('existing')
    expect(readFileSync(join(shownDir('cpMF'), VALID), 'utf8')).toBe('src')
  })
})

// ─── TL-82 … TL-87：登记进文件库 ────────────────────────

describe('TL-82…87 · 摆出来的图登记进文件库', () => {
  it('TL-82 一张小图：(会话, shown, [{快照路径, 源文件名}]) 一次', async () => {
    const sid = freshSid()
    const bytes = pngHeader(40, 24)
    put('tl82/cat.png', bytes)
    await presentImages({ sessionId: sid, workingDirectory: WD, images: one('tl82/cat.png') })
    expect(h.recordSessionFiles).toHaveBeenCalledTimes(1)
    expect(h.recordSessionFiles).toHaveBeenCalledWith(sid, 'shown', [
      { path: join(shownDir(sid), `${sha(bytes)}.png`), name: 'cat.png' }
    ])
  })

  it('TL-83 执行面缩后的大图：只存一份展示快照并登记它（不再有 original 原图快照）', async () => {
    const sid = freshSid()
    const display = Buffer.from('display-only')
    put('tl83/wide.png', pngHeader(2049, 1))
    const local = makeFsExecClient()
    local.readImage.mockResolvedValueOnce({
      mime_type: 'image/png',
      format: 'PNG',
      width: 2048,
      height: 1,
      original_bytes: 100,
      bytes: display.length,
      resized: true,
      reencoded: true,
      full_page_capped: false,
      data: new Uint8Array(display)
    })
    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: one('tl83/wide.png'),
      execClient: local.client
    })
    expect(image).not.toHaveProperty('original')
    expect(image.file).toBe(`${sha(display)}.png`)
    expect(readdirSync(shownDir(sid))).toStrictEqual([image.file])
    expect(h.recordSessionFiles).toHaveBeenCalledWith(sid, 'shown', [
      { path: join(shownDir(sid), image.file), name: 'wide.png' }
    ])
  })

  it('TL-84 符号链接：名字取解析后的源文件名', async () => {
    const sid = freshSid()
    const target = put('tl84/real/photo.png', pngHeader(3, 3))
    symlinkSync(target, join(WD, 'tl84', 'link.png'))
    await presentImages({ sessionId: sid, workingDirectory: WD, images: one('tl84/link.png') })
    expect(h.recordSessionFiles.mock.calls[0][2]).toEqual([
      expect.objectContaining({ name: 'photo.png' })
    ])
  })

  it('TL-85 一次两张：一次调用，两件，按请求的顺序', async () => {
    const sid = freshSid()
    const a = pngHeader(5, 5)
    const b = gifHeader(6, 6)
    put('tl85/a.png', a)
    put('tl85/b.gif', b)
    await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: [
        { path: 'tl85/b.gif', label: 'images[0].path' },
        { path: 'tl85/a.png', label: 'images[1].path' }
      ]
    })
    expect(h.recordSessionFiles).toHaveBeenCalledTimes(1)
    expect(h.recordSessionFiles).toHaveBeenCalledWith(sid, 'shown', [
      { path: join(shownDir(sid), `${sha(b)}.gif`), name: 'b.gif' },
      { path: join(shownDir(sid), `${sha(a)}.png`), name: 'a.png' }
    ])
  })

  it('TL-86 调用整次失败、会话 id 不安全：不登记', async () => {
    put('tl86/ok.png', pngHeader(2, 2))
    await expect(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: WD,
        images: [
          { path: 'tl86/ok.png', label: 'images[0].path' },
          { path: 'tl86/missing.png', label: 'images[1].path' }
        ]
      })
    ).rejects.toThrow()
    await expect(
      presentImages({ sessionId: 'a/b', workingDirectory: WD, images: one('tl86/ok.png') })
    ).rejects.toThrow('This session cannot show images.')
    expect(h.recordSessionFiles).not.toHaveBeenCalled()
  })

  it('TL-87 登记抛错：图照样摆出来', async () => {
    const sid = freshSid()
    const bytes = pngHeader(7, 7)
    put('tl87/a.png', bytes)
    h.recordSessionFiles.mockImplementation(() => {
      throw new Error('library is down')
    })
    const images = await presentImages({
      sessionId: sid,
      workingDirectory: WD,
      images: one('tl87/a.png')
    })
    expect(images.map((i) => i.file)).toEqual([`${sha(bytes)}.png`])
    expect(existsSync(join(shownDir(sid), `${sha(bytes)}.png`))).toBe(true)
  })
})

// ─── D-08 远端 / execClient 模式 ─────────────────────────

describe('D-08 · presentImages 经 execClient 读取（isRemote: true）', () => {
  function makeRemoteExecClient(opts: {
    realpathMap?: Record<string, string | Error>
    statMap?: Record<string, FsStatResult>
    streamMap?: Record<string, Uint8Array[]>
    readImageMap?: Record<string, FsReadImageResult>
  }): {
    client: ExecClient
    realpath: ReturnType<typeof vi.fn>
    stat: ReturnType<typeof vi.fn>
    readBytes: ReturnType<typeof vi.fn>
    readStream: ReturnType<typeof vi.fn>
    readImage: ReturnType<typeof vi.fn>
  } {
    const fullBytes = (p: string): Buffer => {
      const chunks = opts.streamMap?.[p] ?? []
      return Buffer.concat(chunks.map((c) => Buffer.from(c)))
    }
    const realpath = vi.fn(async (p: string) => {
      const entry = opts.realpathMap?.[p]
      if (entry instanceof Error) throw entry
      if (typeof entry === 'string') return entry
      throw new Error(`ENOENT: ${p}`)
    })
    const stat = vi.fn(async (p: string): Promise<FsStatResult> => {
      return (
        opts.statMap?.[p] ?? {
          exists: false,
          is_file: false,
          is_dir: false,
          is_symlink: false
        }
      )
    })
    const readBytes = vi.fn(async (p: string, offset: number, length: number) => {
      const buf = fullBytes(p).subarray(offset, offset + length)
      return {
        bytes_read: buf.length,
        total_size: statMapSize(p),
        eof: true,
        data: new Uint8Array(buf)
      }
    })
    const statMapSize = (p: string): number => opts.statMap?.[p]?.size ?? fullBytes(p).length
    const readStream = vi.fn((p: string) => {
      const chunks = opts.streamMap?.[p] ?? []
      return (async function* () {
        for (const c of chunks) yield c
      })()
    })
    const readImage = vi.fn(async (p: string): Promise<FsReadImageResult> => {
      const hit = opts.readImageMap?.[p]
      if (hit) return hit
      const buf = fullBytes(p)
      const size = parseImagePixelSize(buf) ?? { width: 0, height: 0 }
      return {
        mime_type: 'image/png',
        format: 'PNG',
        width: size.width,
        height: size.height,
        original_bytes: buf.length,
        bytes: buf.length,
        resized: false,
        reencoded: false,
        full_page_capped: false,
        data: new Uint8Array(buf)
      }
    })
    return {
      client: { realpath, stat, readBytes, readStream, readImage } as unknown as ExecClient,
      realpath,
      stat,
      readBytes,
      readStream,
      readImage
    }
  }

  it('D-08 远端 PNG 位图：仅 readBytes 拉 4KiB 头嗅探 + readImage 拉展示字节，不走 readStream / 控制面 fs 全图回拉', async () => {
    const sid = freshSid()
    const display = Buffer.from('remote-display-png')
    const remoteFull = padded(pngHeader(64, 32), 3 * 1024 * 1024)
    const { client, realpath, stat, readBytes, readStream, readImage } = makeRemoteExecClient({
      realpathMap: {
        '/workspace/proj/charts/plot.png': '/workspace/proj/real/plot.png'
      },
      statMap: {
        '/workspace/proj/real/plot.png': {
          exists: true,
          is_file: true,
          is_dir: false,
          is_symlink: false,
          size: remoteFull.length
        }
      },
      streamMap: {
        '/workspace/proj/real/plot.png': [new Uint8Array(remoteFull)]
      },
      readImageMap: {
        '/workspace/proj/real/plot.png': {
          mime_type: 'image/png',
          format: 'PNG',
          width: 64,
          height: 32,
          original_bytes: remoteFull.length,
          bytes: display.length,
          resized: false,
          reencoded: true,
          full_page_capped: false,
          data: new Uint8Array(display)
        }
      }
    })

    const [image] = await presentImages({
      sessionId: sid,
      workingDirectory: '/workspace/proj',
      images: one('charts/plot.png'),
      execClient: client,
      isRemote: true
    })

    expect(realpath).toHaveBeenCalledWith('/workspace/proj/charts/plot.png')
    expect(stat).toHaveBeenCalledWith('/workspace/proj/real/plot.png')
    expect(readBytes).toHaveBeenCalledWith('/workspace/proj/real/plot.png', 0, 4096)
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(readStream).not.toHaveBeenCalled()
    expect(h.readPaths).toEqual([])
    expect(image).toStrictEqual({
      file: `${sha(display)}.png`,
      source: '/workspace/proj/real/plot.png',
      mimeType: 'image/png',
      width: 64,
      height: 32,
      bytes: display.length
    })
    expect(image).not.toHaveProperty('original')
    expect(readFileSync(join(shownDir(sid), image.file)).equals(display)).toBe(true)
  })

  it('D-08 远端路径缺失 / 非文件 / stat 超限 / GIF 流式读取中途超限均拒绝且不落盘', async () => {
    const maxBytes = 20 * 1024 * 1024
    const gifHead = gifHeader(10, 10)
    const { client, readStream, readImage } = makeRemoteExecClient({
      realpathMap: {
        '/workspace/dir': '/workspace/dir',
        '/workspace/huge.png': '/workspace/huge.png',
        '/workspace/stream-overflow.gif': '/workspace/stream-overflow.gif'
      },
      statMap: {
        '/workspace/dir': { exists: true, is_file: false, is_dir: true, is_symlink: false },
        '/workspace/huge.png': {
          exists: true,
          is_file: true,
          is_dir: false,
          is_symlink: false,
          size: maxBytes + 1
        },
        '/workspace/stream-overflow.gif': {
          exists: true,
          is_file: true,
          is_dir: false,
          is_symlink: false,
          size: maxBytes
        }
      },
      streamMap: {
        '/workspace/stream-overflow.gif': [gifHead, new Uint8Array(maxBytes), new Uint8Array(1)]
      }
    })

    // 1. realpath 失败 -> no such file
    await expect(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: '/workspace',
        images: one('missing.png'),
        execClient: client,
        isRemote: true
      })
    ).rejects.toThrow('images[0].path: no such file: /workspace/missing.png')

    // 2. stat.is_file === false -> not a file
    await expect(
      presentImages({
        sessionId: freshSid(),
        workingDirectory: '/workspace',
        images: one('/workspace/dir'),
        execClient: client,
        isRemote: true
      })
    ).rejects.toThrow('images[0].path: not a file: /workspace/dir')

    // 3. stat.size 超限 -> 直接拒绝，不调 readBytes / readStream / readImage
    const sidHuge = freshSid()
    await expect(
      presentImages({
        sessionId: sidHuge,
        workingDirectory: '/workspace',
        images: one('/workspace/huge.png'),
        execClient: client,
        isRemote: true
      })
    ).rejects.toThrow(/the limit is/)
    expect(readStream).not.toHaveBeenCalled()
    expect(readImage).not.toHaveBeenCalled()
    expect(existsSync(shownDir(sidHuge))).toBe(false)

    // 4. GIF 流式透传中途累计超 20MB -> 立即中断并拒绝
    const sidOverflow = freshSid()
    await expect(
      presentImages({
        sessionId: sidOverflow,
        workingDirectory: '/workspace',
        images: one('/workspace/stream-overflow.gif'),
        execClient: client,
        isRemote: true
      })
    ).rejects.toThrow(/exceeds limit/)
    expect(readImage).not.toHaveBeenCalled()
    expect(existsSync(shownDir(sidOverflow))).toBe(false)
  })
})
