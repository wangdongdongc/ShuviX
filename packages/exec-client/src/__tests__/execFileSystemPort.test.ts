import { describe, expect, it, vi } from 'vitest'
import type {
  ExecClient,
  FsDirEntry,
  FsReadBytesResult,
  FsReadLinkResult,
  FsStatResult,
  FsWriteBytesResult
} from '../client'
import { createExecFileSystemPort, type TextEncodingDecoder } from '../execFileSystemPort'

const utf8Encoder = new TextEncoder()

interface MockExecClient {
  stat: ReturnType<typeof vi.fn<(path: string, followSymlinks?: boolean) => Promise<FsStatResult>>>
  readLink: ReturnType<typeof vi.fn<(path: string) => Promise<FsReadLinkResult>>>
  readBytes: ReturnType<
    typeof vi.fn<(path: string, offset: number, length: number) => Promise<FsReadBytesResult>>
  >
  readStream: ReturnType<
    typeof vi.fn<
      (
        path: string,
        opts?: { offset?: number; maxBytes?: number; chunkSize?: number; signal?: AbortSignal }
      ) => AsyncIterable<Uint8Array>
    >
  >
  writeBytes: ReturnType<
    typeof vi.fn<
      (
        path: string,
        data: Uint8Array,
        opts?: { createDirs?: boolean; atomic?: boolean; append?: boolean }
      ) => Promise<FsWriteBytesResult>
    >
  >
  readdir: ReturnType<typeof vi.fn<(path: string) => Promise<FsDirEntry[]>>>
  rename: ReturnType<
    typeof vi.fn<
      (
        from: string,
        to: string,
        opts?: { noClobber?: boolean; createDirs?: boolean }
      ) => Promise<void>
    >
  >
  remove: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>
}

function createMockExecClient(): MockExecClient {
  return {
    stat: vi.fn(),
    readLink: vi.fn(),
    readBytes: vi.fn(),
    readStream: vi.fn(),
    writeBytes: vi.fn(),
    readdir: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn()
  }
}

function asExecClient(mock: MockExecClient): ExecClient {
  return mock as unknown as ExecClient
}

function wireBytesToClient(
  mock: MockExecClient,
  fullBytes: Uint8Array,
  streamChunks?: Uint8Array[]
): void {
  mock.readBytes.mockImplementation(async (_path, offset, length) => {
    const end = Math.min(fullBytes.byteLength, offset + length)
    const slice = offset >= fullBytes.byteLength ? new Uint8Array(0) : fullBytes.slice(offset, end)
    return {
      bytes_read: slice.byteLength,
      total_size: fullBytes.byteLength,
      eof: offset + slice.byteLength >= fullBytes.byteLength,
      data: slice
    }
  })

  mock.readStream.mockImplementation((_path, opts) => {
    const startOffset = opts?.offset ?? 0
    return {
      async *[Symbol.asyncIterator]() {
        if (streamChunks) {
          for (const chunk of streamChunks) {
            if (opts?.signal?.aborted) return
            yield chunk
          }
          return
        }
        if (startOffset < fullBytes.byteLength) {
          yield fullBytes.slice(startOffset)
        }
      }
    }
  })
}

async function collectAsync<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of iterable) {
    out.push(item)
  }
  return out
}

function encodeUtf16(str: string, littleEndian: boolean, withBom = true): Uint8Array {
  const bomOffset = withBom ? 2 : 0
  const buf = new Uint8Array(bomOffset + str.length * 2)
  const view = new DataView(buf.buffer)
  if (withBom) {
    buf[0] = littleEndian ? 0xff : 0xfe
    buf[1] = littleEndian ? 0xfe : 0xff
  }
  for (let i = 0; i < str.length; i++) {
    view.setUint16(bomOffset + i * 2, str.charCodeAt(i), littleEndian)
  }
  return buf
}

describe('FSP: ExecFileSystemPort 契约适配', () => {
  it('FSP-01 stat(path) 存在时映射字段并默认 followSymlinks=true，不存在返回 null', async () => {
    const mock = createMockExecClient()
    const port = createExecFileSystemPort(() => asExecClient(mock))

    mock.stat.mockResolvedValueOnce({
      exists: true,
      is_file: true,
      is_dir: false,
      size: 4096,
      mtime_ms: 1700000000123
    })
    await expect(port.stat('/tmp/a.txt')).resolves.toEqual({
      isFile: true,
      isDirectory: false,
      size: 4096,
      mtimeMs: 1700000000123
    })
    expect(mock.stat).toHaveBeenCalledWith('/tmp/a.txt', true)

    mock.stat.mockResolvedValueOnce({
      exists: true,
      is_file: false,
      is_dir: true
    })
    await expect(port.stat('/tmp/dir')).resolves.toEqual({
      isFile: false,
      isDirectory: true,
      size: 0,
      mtimeMs: 0
    })

    mock.stat.mockResolvedValueOnce({ exists: false })
    await expect(port.stat('/tmp/missing')).resolves.toBeNull()
  })

  it('FSP-02 readLink(path) 符号链接返回 { target, resolved }，非链接或字段缺失返回 null', async () => {
    const mock = createMockExecClient()
    const port = createExecFileSystemPort(() => asExecClient(mock))

    mock.readLink.mockResolvedValueOnce({
      is_symlink: true,
      target: '../real.txt',
      resolved: '/tmp/real.txt'
    })
    await expect(port.readLink!('/tmp/sub/link')).resolves.toEqual({
      target: '../real.txt',
      resolved: '/tmp/real.txt'
    })

    mock.readLink.mockResolvedValueOnce({ is_symlink: false })
    await expect(port.readLink!('/tmp/plain')).resolves.toBeNull()

    mock.readLink.mockResolvedValueOnce({ is_symlink: true, target: 'x' })
    await expect(port.readLink!('/tmp/incomplete')).resolves.toBeNull()
  })

  it('FSP-03 readTextLines 空文件、LF/CRLF/CR/混合行尾、末行有无换行、跨 chunk CRLF 及跨 8192B 多字节 UTF-8', async () => {
    // 1. 空文件 -> 0 行，不触发 readStream
    {
      const mock = createMockExecClient()
      wireBytesToClient(mock, new Uint8Array(0))
      const port = createExecFileSystemPort(() => asExecClient(mock))
      await expect(collectAsync(port.readTextLines('/empty'))).resolves.toEqual([])
      expect(mock.readStream).not.toHaveBeenCalled()
    }

    // 2. LF / CRLF / 独立 CR / 混合行尾 / 末行有与无换行
    const cases: Array<{ name: string; content: string; expected: string[] }> = [
      { name: 'LF with trailing newline', content: 'a\nb\nc\n', expected: ['a', 'b', 'c'] },
      { name: 'LF without trailing newline', content: 'a\nb\nc', expected: ['a', 'b', 'c'] },
      { name: 'CRLF with trailing newline', content: 'a\r\nb\r\n', expected: ['a', 'b'] },
      { name: 'CRLF without trailing newline', content: 'a\r\nb', expected: ['a', 'b'] },
      { name: 'standalone CR with trailing CR', content: 'a\rb\r', expected: ['a', 'b'] },
      { name: 'standalone CR without trailing CR', content: 'a\rb', expected: ['a', 'b'] },
      {
        name: 'mixed line endings',
        content: 'l1\r\nl2\rl3\nl4',
        expected: ['l1', 'l2', 'l3', 'l4']
      }
    ]

    for (const tc of cases) {
      const mock = createMockExecClient()
      wireBytesToClient(mock, utf8Encoder.encode(tc.content))
      const port = createExecFileSystemPort(() => asExecClient(mock))
      expect(await collectAsync(port.readTextLines('/f')), tc.name).toEqual(tc.expected)
    }

    // 3. \r 与 \n 跨 chunk 边界切分（head 以 \r 结尾，后续 stream 以 \n 开头）
    {
      const mock = createMockExecClient()
      const head = utf8Encoder.encode('alpha\r')
      const tail1 = utf8Encoder.encode('\nbeta\r')
      const tail2 = utf8Encoder.encode('\ngamma')
      mock.readBytes.mockResolvedValueOnce({
        bytes_read: head.byteLength,
        total_size: head.byteLength + tail1.byteLength + tail2.byteLength,
        eof: false,
        data: head
      })
      mock.readStream.mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {
          yield tail1
          yield tail2
        }
      })

      const port = createExecFileSystemPort(() => asExecClient(mock))
      await expect(collectAsync(port.readTextLines('/split-crlf'))).resolves.toEqual([
        'alpha',
        'beta',
        'gamma'
      ])
    }

    // 4. 多字节 UTF-8 字符跨越 8192 字节探测边界（8190 个 'a' + 4 字节 emoji '😀' + '\n' + '中文'）
    {
      const prefix = 'a'.repeat(8190)
      const fullStr = `${prefix}😀\n中文行`
      const fullBytes = utf8Encoder.encode(fullStr)
      // '😀' 占字节 [8190, 8191, 8192, 8193]，正好被 8192 切为前半 2 字节 + 后半 2 字节
      expect(fullBytes.byteLength).toBeGreaterThan(8192)

      const mock = createMockExecClient()
      wireBytesToClient(mock, fullBytes)
      const port = createExecFileSystemPort(() => asExecClient(mock))
      const lines = await collectAsync(port.readTextLines('/utf8-8192'))
      expect(lines).toEqual([`${prefix}😀`, '中文行'])
      expect(lines[0]).not.toContain('\uFFFD')
      expect(mock.readStream).toHaveBeenCalledWith(
        '/utf8-8192',
        expect.objectContaining({ offset: 8192 })
      )
    }
  })

  it('FSP-04 readTextLines 首行剥离 UTF-8 BOM、非首行保留、UTF-16LE/BE 探测、自定义编码器与 escapeControlChars', async () => {
    // 1. 首行剥离 UTF-8 BOM，第二行开头的 U+FEFF 保留
    {
      const mock = createMockExecClient()
      const bytes = utf8Encoder.encode('\uFEFFfirst\n\uFEFFsecond\n')
      wireBytesToClient(mock, bytes)
      const port = createExecFileSystemPort(() => asExecClient(mock))
      await expect(collectAsync(port.readTextLines('/bom.txt'))).resolves.toEqual([
        'first',
        '\uFEFFsecond'
      ])
    }

    // 2. UTF-16LE 与 UTF-16BE 默认 BOM 探测
    {
      const leBytes = encodeUtf16('你好\r\n世界', true, true)
      const mockLe = createMockExecClient()
      wireBytesToClient(mockLe, leBytes)
      const portLe = createExecFileSystemPort(() => asExecClient(mockLe))
      await expect(collectAsync(portLe.readTextLines('/le.txt'))).resolves.toEqual(['你好', '世界'])

      const beBytes = encodeUtf16('你好\r\n世界', false, true)
      const mockBe = createMockExecClient()
      wireBytesToClient(mockBe, beBytes)
      const portBe = createExecFileSystemPort(() => asExecClient(mockBe))
      await expect(collectAsync(portBe.readTextLines('/be.txt'))).resolves.toEqual(['你好', '世界'])
    }

    // 3. 自定义 detectEncoding + encodingDecoder + escapeControlChars（含自定义解码器保留首行 BOM 的兜底剥离）
    {
      const mock = createMockExecClient()
      wireBytesToClient(mock, new Uint8Array([0x01, 0x02, 0x03]))

      const detectEncoding = vi.fn(() => 'gb18030')
      const encodingDecoder: TextEncodingDecoder = {
        async *decodeChunks(chunks, encoding) {
          expect(encoding).toBe('gb18030')
          for await (const _chunk of chunks) {
            yield '\uFEFFraw\x07line1\nline\x1b2'
          }
        },
        decodeFull: vi.fn(() => '')
      }
      const escapeControlChars = vi.fn((line: string) =>
        line.replaceAll('\x07', '<BEL>').replaceAll('\x1b', '<ESC>')
      )

      const port = createExecFileSystemPort(() => asExecClient(mock), {
        detectEncoding,
        encodingDecoder,
        escapeControlChars
      })

      await expect(collectAsync(port.readTextLines('/legacy.txt'))).resolves.toEqual([
        'raw<BEL>line1',
        'line<ESC>2'
      ])
      expect(detectEncoding).toHaveBeenCalledTimes(1)
      expect(escapeControlChars).toHaveBeenCalledTimes(2)
    }
  })

  it('FSP-05 readFile 拼接多 chunk、保留原始 UTF-8 BOM 与 CRLF、支持 UTF-16 与自定义 encodingDecoder.decodeFull', async () => {
    // 1. UTF-8 多 chunk 拼接，严格保留首部 \uFEFF 与 \r\n
    {
      const mock = createMockExecClient()
      const full = utf8Encoder.encode('\uFEFFline1\r\nline2\r\n')
      wireBytesToClient(mock, full, [full.slice(0, 5), full.slice(5, 11), full.slice(11)])
      const port = createExecFileSystemPort(() => asExecClient(mock))

      const content = await port.readFile('/bom-crlf.txt')
      expect(content).toBe('\uFEFFline1\r\nline2\r\n')
      expect(content.startsWith('\uFEFF')).toBe(true)
    }

    // 2. UTF-16LE 与 UTF-16BE 默认探测并保留 BOM
    {
      const le = encodeUtf16('abc\r\n中文', true, true)
      const mockLe = createMockExecClient()
      wireBytesToClient(mockLe, le, [le.slice(0, 4), le.slice(4)])
      const portLe = createExecFileSystemPort(() => asExecClient(mockLe))
      expect(await portLe.readFile('/u16le.txt')).toBe('\uFEFFabc\r\n中文')

      const be = encodeUtf16('abc\r\n中文', false, true)
      const mockBe = createMockExecClient()
      wireBytesToClient(mockBe, be, [be.slice(0, 4), be.slice(4)])
      const portBe = createExecFileSystemPort(() => asExecClient(mockBe))
      expect(await portBe.readFile('/u16be.txt')).toBe('\uFEFFabc\r\n中文')
    }

    // 3. 自定义 detectEncoding + encodingDecoder.decodeFull
    {
      const mock = createMockExecClient()
      const c1 = new Uint8Array([0xb0, 0xa1])
      const c2 = new Uint8Array([0xb0, 0xa2])
      wireBytesToClient(mock, new Uint8Array([0xb0, 0xa1, 0xb0, 0xa2]), [c1, c2])

      const detectEncoding = vi.fn(() => 'gbk')
      const decodeFull = vi.fn((bytes: Uint8Array, encoding: string) => {
        expect(Array.from(bytes)).toEqual([0xb0, 0xa1, 0xb0, 0xa2])
        expect(encoding).toBe('gbk')
        return '啊阿'
      })
      const encodingDecoder: TextEncodingDecoder = {
        async *decodeChunks() {
          // unused in readFile
        },
        decodeFull
      }

      const port = createExecFileSystemPort(() => asExecClient(mock), {
        detectEncoding,
        encodingDecoder
      })
      await expect(port.readFile('/gbk.txt')).resolves.toBe('啊阿')
      expect(decodeFull).toHaveBeenCalledTimes(1)
    }
  })

  it('FSP-06 readBytes / writeFile / readdir / rename / remove 参数委派且支持异步 getClient', async () => {
    const mock = createMockExecClient()
    const getClient = vi.fn(async () => asExecClient(mock))
    const port = createExecFileSystemPort(getClient)

    // readBytes
    const sample = new Uint8Array([1, 2, 3, 4])
    mock.readBytes.mockResolvedValueOnce({
      bytes_read: 4,
      total_size: 10,
      eof: false,
      data: sample
    })
    const readRes = await port.readBytes('/f', 2, 4)
    expect(Array.from(readRes)).toEqual([1, 2, 3, 4])
    expect(mock.readBytes).toHaveBeenCalledWith('/f', 2, 4)

    // writeFile -> createDirs: true
    mock.writeBytes.mockResolvedValueOnce({ bytes_written: 11, mtime_ms: 123 })
    await port.writeFile('/dir/new.txt', 'hello 世界')
    expect(mock.writeBytes).toHaveBeenCalledTimes(1)
    const [wPath, wData, wOpts] = mock.writeBytes.mock.calls[0]
    expect(wPath).toBe('/dir/new.txt')
    expect(Array.from(wData)).toEqual(Array.from(utf8Encoder.encode('hello 世界')))
    expect(wOpts).toEqual({ createDirs: true })

    // readdir
    mock.readdir.mockResolvedValueOnce([
      { name: 'a.txt', is_dir: false, is_file: true, is_symlink: false },
      { name: 'sub', is_dir: true, is_file: false, is_symlink: false }
    ])
    await expect(port.readdir('/dir')).resolves.toEqual([
      { name: 'a.txt', isDirectory: false },
      { name: 'sub', isDirectory: true }
    ])

    // rename -> noClobber: true, createDirs: true
    mock.rename.mockResolvedValueOnce(undefined)
    await port.rename!('/dir/a.txt', '/dir/sub/b.txt')
    expect(mock.rename).toHaveBeenCalledWith('/dir/a.txt', '/dir/sub/b.txt', {
      noClobber: true,
      createDirs: true
    })

    // remove
    mock.remove.mockResolvedValueOnce(undefined)
    await port.remove!('/dir/sub/b.txt')
    expect(mock.remove).toHaveBeenCalledWith('/dir/sub/b.txt')

    expect(getClient).toHaveBeenCalledTimes(5)
  })

  it('FSP-RB-01 readBytes 跨帧循环精确拼接（length<=0 / 单帧直出 / 多帧钳制拼接 / 提前 EOF / 空片防死循环）', async () => {
    // 1. length <= 0 直接返回空 Uint8Array 且不调用 client.readBytes
    {
      const mock = createMockExecClient()
      const port = createExecFileSystemPort(() => asExecClient(mock))
      expect((await port.readBytes('/f', 0, 0)).byteLength).toBe(0)
      expect((await port.readBytes('/f', 10, -5)).byteLength).toBe(0)
      expect(mock.readBytes).not.toHaveBeenCalled()
    }

    // 2. 单帧钳制（每次最多返回 4 字节）：请求 offset=2, length=10 -> 循环 3 次并按 offset+total / length-total 递进
    {
      const mock = createMockExecClient()
      const full = new Uint8Array(20)
      for (let i = 0; i < full.length; i++) full[i] = i + 100
      const maxPerCall = 4
      mock.readBytes.mockImplementation(async (_path, offset, length) => {
        const take = Math.min(length, maxPerCall, Math.max(0, full.byteLength - offset))
        const slice = full.slice(offset, offset + take)
        return {
          bytes_read: slice.byteLength,
          total_size: full.byteLength,
          eof: offset + slice.byteLength >= full.byteLength,
          data: slice
        }
      })

      const port = createExecFileSystemPort(() => asExecClient(mock))
      const out = await port.readBytes('/clamped.bin', 2, 10)
      expect(Array.from(out)).toEqual(Array.from(full.slice(2, 12)))
      expect(mock.readBytes.mock.calls).toEqual([
        ['/clamped.bin', 2, 10],
        ['/clamped.bin', 6, 6],
        ['/clamped.bin', 10, 2]
      ])
    }

    // 3. 文件比请求短：中途命中 eof=true 提前结束，返回实际已读字节
    {
      const mock = createMockExecClient()
      mock.readBytes
        .mockResolvedValueOnce({
          bytes_read: 3,
          total_size: 5,
          eof: false,
          data: new Uint8Array([1, 2, 3])
        })
        .mockResolvedValueOnce({
          bytes_read: 2,
          total_size: 5,
          eof: true,
          data: new Uint8Array([4, 5])
        })
      const port = createExecFileSystemPort(() => asExecClient(mock))
      const out = await port.readBytes('/short.bin', 0, 100)
      expect(Array.from(out)).toEqual([1, 2, 3, 4, 5])
      expect(mock.readBytes).toHaveBeenCalledTimes(2)
    }

    // 4. 防御性退出：后续响应 data 为空且误报 eof=false 时立即终止不死循环
    {
      const mock = createMockExecClient()
      mock.readBytes
        .mockResolvedValueOnce({
          bytes_read: 2,
          total_size: 10,
          eof: false,
          data: new Uint8Array([9, 8])
        })
        .mockResolvedValueOnce({
          bytes_read: 0,
          total_size: 10,
          eof: false,
          data: new Uint8Array(0)
        })
      const port = createExecFileSystemPort(() => asExecClient(mock))
      const out = await port.readBytes('/stalled.bin', 0, 10)
      expect(Array.from(out)).toEqual([9, 8])
      expect(mock.readBytes).toHaveBeenCalledTimes(2)
    }
  })
})
