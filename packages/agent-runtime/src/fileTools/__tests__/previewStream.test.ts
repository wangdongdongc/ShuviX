/**
 * previewFile / classifyPreviewFile 流式预览选项单测（任务 A：inlineBinaryBytes:false 与 maxTextBytes）。
 *
 * 内存 FileSystemPort 只实现 stat + readBytes，其余方法抛错；readBytes 记录全部读取范围，
 * 以「大图只读 ≤64 KiB 文件头、SVG / Office 零字节读取、超限文本只嗅探 8 KiB 不整读」钉内存不变量。
 */
import { describe, expect, it } from 'vitest'
import {
  classifyPreviewFile,
  previewFile,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_MARKDOWN_MAX_BYTES,
  PREVIEW_OFFICE_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  textPreviewCap
} from '../preview'
import type { FileSystemPort } from '../port'

const KiB = 1024
const MiB = 1024 * 1024

/** PNG 签名 + IHDR 宽高（大端 uint32），其余填非零字节避免 NUL 干扰 */
function pngHeader(w: number, h: number, totalLen = 128): Uint8Array {
  const b = new Uint8Array(totalLen).fill(0x41)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const dv = new DataView(b.buffer)
  dv.setUint32(8, 13)
  b.set([0x49, 0x48, 0x44, 0x52], 12)
  dv.setUint32(16, w)
  dv.setUint32(20, h)
  b[24] = 8
  b[25] = 2
  return b
}

interface MemSpec {
  size: number
  bytes?: Uint8Array
}

function memPort(files: Record<string, MemSpec>): FileSystemPort & {
  reads: Array<{ path: string; offset: number; length: number }>
} {
  const reads: Array<{ path: string; offset: number; length: number }> = []
  return {
    reads,
    async stat(path) {
      const f = files[path]
      if (!f) return null
      return { isFile: true, isDirectory: false, size: f.size, mtimeMs: 0 }
    },
    async readBytes(path, offset, length) {
      reads.push({ path, offset, length })
      const f = files[path]
      if (!f) throw new Error(`not found: ${path}`)
      const src = f.bytes ?? new Uint8Array(Math.min(f.size, 8192)).fill(0x61)
      return src.subarray(offset, Math.min(src.length, offset + length))
    },
    readTextLines: () => {
      throw new Error('not used by previewFile')
    },
    readFile: () => {
      throw new Error('not used by previewFile')
    },
    writeFile: () => {
      throw new Error('not used by previewFile')
    },
    readdir: () => {
      throw new Error('not used by previewFile')
    }
  }
}

describe('inlineBinaryBytes:false：image / office 不内联 base64', () => {
  it('PV-01 8 MiB PNG 只读一次 64 KiB 头（(path, 0, 65536)），带尺寸且无 dataBase64；classify 零读取', async () => {
    const head = pngHeader(320, 200, 64 * KiB)
    const port = memPort({ '/remote/a.png': { size: 8 * MiB, bytes: head } })
    const p = '/remote/a.png'

    const cls = await classifyPreviewFile(port, p, { inlineBinaryBytes: false })
    expect(cls.kind).toBe('image')
    expect(port.reads).toHaveLength(0)

    const r = await previewFile(port, p, p, { inlineBinaryBytes: false })
    expect(r.kind).toBe('image')
    if (r.kind !== 'image') return
    expect(r.mimeType).toBe('image/png')
    expect(r.size).toBe(8 * MiB)
    expect(r.pixelWidth).toBe(320)
    expect(r.pixelHeight).toBe(200)
    expect(r).not.toHaveProperty('dataBase64')
    expect(port.reads).toEqual([{ path: p, offset: 0, length: 65536 }])
  })

  it('PV-02 小 PNG（128 字节 < 64 KiB）只读 min(size, 65536)=128 字节', async () => {
    const p = '/small/a.png'
    const port = memPort({ [p]: { size: 128, bytes: pngHeader(64, 32, 128) } })
    const r = await previewFile(port, p, p, { inlineBinaryBytes: false })
    expect(r.kind).toBe('image')
    if (r.kind !== 'image') return
    expect(r.pixelWidth).toBe(64)
    expect(r.pixelHeight).toBe(32)
    expect(r).not.toHaveProperty('dataBase64')
    expect(port.reads).toEqual([{ path: p, offset: 0, length: 128 }])
  })

  it('PV-03 SVG 零 readBytes，结果无 dataBase64、pixelWidth/Height 为 undefined', async () => {
    const p = '/remote/a.svg'
    const port = memPort({ [p]: { size: 50_000 } })
    const r = await previewFile(port, p, '/display/a.svg', { inlineBinaryBytes: false })
    expect(r).not.toHaveProperty('dataBase64')
    expect(r).toMatchObject({
      kind: 'image',
      path: '/display/a.svg',
      mimeType: 'image/svg+xml',
      size: 50_000,
      ext: '.svg'
    })
    if (r.kind === 'image') {
      expect(r.pixelWidth).toBeUndefined()
      expect(r.pixelHeight).toBeUndefined()
    }
    expect(port.reads).toHaveLength(0)
  })

  it('PV-04 Office docx / sheet 零 readBytes，回填 displayPath 且无 dataBase64', async () => {
    for (const [file, officeKind] of [
      ['/port/r.docx', 'docx'],
      ['/port/r.xlsx', 'sheet']
    ] as const) {
      const port = memPort({ [file]: { size: 4096 } })
      const r = await previewFile(port, file, '/shown/display' + file.slice(-5), {
        inlineBinaryBytes: false
      })
      expect(r.kind).toBe('office')
      expect(r).not.toHaveProperty('dataBase64')
      expect(r).toMatchObject({
        kind: 'office',
        officeKind,
        size: 4096,
        path: '/shown/display' + file.slice(-5)
      })
      expect(port.reads).toHaveLength(0)
    }
  })

  it('PV-05 inlineBinaryBytes:false 下 image/svg/office 体积上限不放宽且 0 次 readBytes', async () => {
    const cases = [
      ['/a.png', PREVIEW_IMAGE_MAX_BYTES, PREVIEW_IMAGE_MAX_BYTES],
      ['/a.svg', PREVIEW_IMAGE_MAX_BYTES, PREVIEW_IMAGE_MAX_BYTES],
      ['/a.docx', PREVIEW_OFFICE_MAX_BYTES, PREVIEW_OFFICE_MAX_BYTES]
    ] as const
    for (const [p, size, cap] of cases) {
      const port = memPort({ [p]: { size: size + 1 } })
      const r = await previewFile(port, p, p, { inlineBinaryBytes: false })
      expect(r).toEqual({ kind: 'too-large', path: p, size: size + 1, cap })
      expect(port.reads).toHaveLength(0)
    }
  })

  it('PV-06 JPEG 等头不含可识别尺寸时 pixelWidth/Height 为 undefined 且不整读兜底', async () => {
    const p = '/remote/a.jpg'
    const jpeg = new Uint8Array(64 * KiB).fill(0xff)
    const port = memPort({ [p]: { size: 5 * MiB, bytes: jpeg } })
    const r = await previewFile(port, p, p, { inlineBinaryBytes: false })
    expect(r.kind).toBe('image')
    if (r.kind !== 'image') return
    expect(r.pixelWidth).toBeUndefined()
    expect(r.pixelHeight).toBeUndefined()
    expect(r).not.toHaveProperty('dataBase64')
    expect(port.reads).toEqual([{ path: p, offset: 0, length: 65536 }])
  })

  it('PV-10 默认 / {} / inlineBinaryBytes:true 仍整读 base64 内联图片与 Office', async () => {
    const pngBytes = pngHeader(320, 200, 128)
    const docxBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4])
    for (const opts of [undefined, {}, { inlineBinaryBytes: true }] as const) {
      const port = memPort({
        '/a.png': { size: pngBytes.length, bytes: pngBytes },
        '/a.docx': { size: docxBytes.length, bytes: docxBytes }
      })
      const img = await previewFile(port, '/a.png', '/a.png', opts)
      expect(img.kind).toBe('image')
      if (img.kind === 'image') {
        expect(img.pixelWidth).toBe(320)
        expect(img.pixelHeight).toBe(200)
        expect(img.dataBase64).toBeDefined()
        expect(Buffer.from(img.dataBase64!, 'base64').equals(Buffer.from(pngBytes))).toBe(true)
      }
      const doc = await previewFile(port, '/a.docx', '/a.docx', opts)
      expect(doc.kind).toBe('office')
      if (doc.kind === 'office') {
        expect(Buffer.from(doc.dataBase64!, 'base64').equals(Buffer.from(docxBytes))).toBe(true)
      }
    }
    expect(textPreviewCap('.txt')).toBe(PREVIEW_TEXT_MAX_BYTES)
    expect(PREVIEW_TEXT_MAX_BYTES).toBe(50 * MiB)
  })
})

describe('maxTextBytes：只盖非 Markdown 文本上限', () => {
  it('PV-07 6 MiB .log/.txt（含大写扩展名）在 maxTextBytes=5MiB 下 too-large 且只嗅探 8192 一次', async () => {
    for (const p of ['/r/a.log', '/r/b.txt', '/r/c.LOG', '/r/d.TXT']) {
      const head = new Uint8Array(8192).fill(0x61)
      const port = memPort({ [p]: { size: 6 * MiB, bytes: head } })
      const r = await previewFile(port, p, p, {
        inlineBinaryBytes: false,
        maxTextBytes: 5 * MiB
      })
      expect(r).toMatchObject({ kind: 'too-large', size: 6 * MiB, cap: 5 * MiB })
      expect(port.reads).toHaveLength(1)
      expect(port.reads[0].offset).toBe(0)
      expect(port.reads[0].length).toBeLessThanOrEqual(8192)
    }
  })

  it('PV-08 size 恰好等于 maxTextBytes（5 MiB）放行，发生整读 readBytes(path, 0, 5MiB)', async () => {
    const p = '/r/boundary.txt'
    const port = memPort({ [p]: { size: 5 * MiB } })
    const r = await previewFile(port, p, p, { inlineBinaryBytes: false, maxTextBytes: 5 * MiB })
    expect(r.kind).toBe('text')
    expect(port.reads).toHaveLength(2)
    expect(port.reads[0]).toEqual({ path: p, offset: 0, length: 8192 })
    expect(port.reads[1]).toEqual({ path: p, offset: 0, length: 5 * MiB })
  })

  it('PV-09 Markdown 恒守 2 MiB 上限，不受 maxTextBytes 放宽也不被误伤', async () => {
    for (const [name, size] of [
      ['a.md', 2.5 * MiB],
      ['b.md', 3 * MiB],
      ['c.markdown', 2.5 * MiB]
    ] as const) {
      const p = `/m/${name}`
      const port = memPort({ [p]: { size, bytes: new Uint8Array(8192).fill(0x61) } })
      const r = await previewFile(port, p, p, {
        inlineBinaryBytes: false,
        maxTextBytes: 50 * MiB
      })
      expect(r).toMatchObject({ kind: 'too-large', cap: PREVIEW_MARKDOWN_MAX_BYTES, size })
      expect(port.reads).toHaveLength(1)
      expect(port.reads[0].length).toBeLessThanOrEqual(8192)
    }

    const cap5 = { inlineBinaryBytes: false, maxTextBytes: 5 * MiB }
    // 1.5 MiB .md 允许
    const md15 = memPort({
      '/m/ok.md': { size: 1.5 * MiB, bytes: new Uint8Array(8192).fill(0x61) }
    })
    expect((await previewFile(md15, '/m/ok.md', '/m/ok.md', cap5)).kind).toBe('text')
    // 3 MiB .txt 允许而 3 MiB .md 不允许
    const txt3 = memPort({ '/t/ok.txt': { size: 3 * MiB, bytes: new Uint8Array(8192).fill(0x61) } })
    expect((await previewFile(txt3, '/t/ok.txt', '/t/ok.txt', cap5)).kind).toBe('text')
    const md3 = memPort({ '/m/no.md': { size: 3 * MiB, bytes: new Uint8Array(8192).fill(0x61) } })
    const no = await previewFile(md3, '/m/no.md', '/m/no.md', cap5)
    expect(no).toMatchObject({ kind: 'too-large', cap: 2 * MiB })
    expect(md3.reads).toHaveLength(1)
    expect(md3.reads[0].length).toBeLessThanOrEqual(8192)

    expect(textPreviewCap('.md', 50 * MiB)).toBe(2 * MiB)
    expect(textPreviewCap('.log', 5 * MiB)).toBe(5 * MiB)
  })
})
