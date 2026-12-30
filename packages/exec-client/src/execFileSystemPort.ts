import type { DirEntry, FileStat, FileSystemPort } from '@shuvix/agent-runtime'
import type { ExecClient } from './client'

/** Optional legacy encoding decoder hook (e.g. iconv-lite on Desktop; pure UTF-8/16 on iOS). */
export interface TextEncodingDecoder {
  decodeChunks(chunks: AsyncIterable<Uint8Array>, encoding: string): AsyncIterable<string>
  decodeFull(bytes: Uint8Array, encoding: string): string
}

export interface ExecFileSystemPortOptions {
  /** Detect file encoding from leading sample bytes (defaults to UTF-8 / UTF-16 BOM). */
  detectEncoding?: (sample: Uint8Array) => string
  /** Optional legacy encoding decoder (e.g. GB18030 via iconv-lite on Desktop). */
  encodingDecoder?: TextEncodingDecoder
  /** Optional control-character escaping applied to streamed lines. */
  escapeControlChars?: (line: string) => string
}

const utf8Encoder = new TextEncoder()

function defaultDetectEncoding(sample: Uint8Array): string {
  if (sample.byteLength >= 2) {
    if (sample[0] === 0xff && sample[1] === 0xfe) return 'utf-16le'
    if (sample[0] === 0xfe && sample[1] === 0xff) return 'utf-16be'
  }
  return 'utf-8'
}

async function* defaultDecodeChunks(
  chunks: AsyncIterable<Uint8Array>,
  encoding: string
): AsyncGenerator<string> {
  const decoder = new TextDecoder(encoding)
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true })
    if (text) yield text
  }
  const tail = decoder.decode()
  if (tail) yield tail
}

async function* splitLines(
  textChunks: AsyncIterable<string>,
  escape?: (line: string) => string
): AsyncGenerator<string> {
  let pending = ''
  for await (const chunk of textChunks) {
    if (!chunk) continue
    pending += chunk
    let start = 0
    for (let i = 0; i < pending.length; i++) {
      const ch = pending[i]
      if (ch !== '\n' && ch !== '\r') continue
      if (ch === '\r' && i + 1 === pending.length) break
      const line = pending.slice(start, i)
      yield escape ? escape(line) : line
      if (ch === '\r' && pending[i + 1] === '\n') i++
      start = i + 1
    }
    pending = pending.slice(start)
  }
  if (!pending) return
  const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending
  yield escape ? escape(line) : line
}

/**
 * Create a `FileSystemPort` backed by a SEP v1 `ExecClient`.
 * Works identically for Desktop local host (`LocalExecDriver`), Desktop Unkernel,
 * iOS Unkernel, and future Docker/SSH execution environments.
 */
export function createExecFileSystemPort(
  getClient: () => Promise<ExecClient> | ExecClient,
  options: ExecFileSystemPortOptions = {}
): FileSystemPort {
  const detectEncoding = options.detectEncoding ?? defaultDetectEncoding

  return {
    async stat(path: string): Promise<FileStat | null> {
      const client = await getClient()
      const res = await client.stat(path, true)
      if (!res.exists) return null
      return {
        isFile: Boolean(res.is_file),
        isDirectory: Boolean(res.is_dir),
        size: res.size ?? 0,
        mtimeMs: res.mtime_ms ?? 0
      }
    },

    async *readTextLines(path: string): AsyncIterable<string> {
      const client = await getClient()
      // Probe leading bytes for BOM / encoding detection
      const head = await client.readBytes(path, 0, 8192)
      if (head.total_size === 0) return

      const encoding = detectEncoding(head.data)
      const ac = new AbortController()
      const stream = (async function* (): AsyncGenerator<Uint8Array> {
        yield head.data
        if (!head.eof) {
          for await (const chunk of client.readStream(path, {
            offset: head.bytes_read,
            signal: ac.signal
          })) {
            yield chunk
          }
        }
      })()

      const decoded = options.encodingDecoder
        ? options.encodingDecoder.decodeChunks(stream, encoding)
        : defaultDecodeChunks(stream, encoding)

      let isFirstLine = true
      try {
        for await (const line of splitLines(decoded, options.escapeControlChars)) {
          // Strip leading UTF-8 BOM on first line if present (matching readline/nodeFileSystemPort)
          if (isFirstLine) {
            isFirstLine = false
            yield line.startsWith('\uFEFF') ? line.slice(1) : line
          } else {
            yield line
          }
        }
      } finally {
        ac.abort()
      }
    },

    async readFile(path: string): Promise<string> {
      const client = await getClient()
      const chunks: Uint8Array[] = []
      let total = 0
      for await (const chunk of client.readStream(path)) {
        chunks.push(chunk)
        total += chunk.byteLength
      }
      const full = new Uint8Array(total)
      let off = 0
      for (const c of chunks) {
        full.set(c, off)
        off += c.byteLength
      }
      const encoding = detectEncoding(full.subarray(0, 8192))
      if (options.encodingDecoder) {
        return options.encodingDecoder.decodeFull(full, encoding)
      }
      return new TextDecoder(encoding, { ignoreBOM: true }).decode(full)
    },

    async readBytes(path: string, offset: number, length: number): Promise<Uint8Array> {
      if (length <= 0) return new Uint8Array(0)
      const client = await getClient()
      const first = await client.readBytes(path, offset, length)
      if (first.eof || first.data.byteLength >= length || first.data.byteLength === 0) {
        return first.data
      }
      // Single fs.read_bytes is clamped to max_frame_bytes - 512 (~16MB); loop for larger reads.
      const chunks: Uint8Array[] = [first.data]
      let total = first.data.byteLength
      while (total < length) {
        const next = await client.readBytes(path, offset + total, length - total)
        if (next.data.byteLength > 0) {
          chunks.push(next.data)
          total += next.data.byteLength
        }
        if (next.eof || next.data.byteLength === 0) break
      }
      const out = new Uint8Array(total)
      let pos = 0
      for (const c of chunks) {
        out.set(c, pos)
        pos += c.byteLength
      }
      return out
    },

    async writeFile(path: string, content: string): Promise<void> {
      const client = await getClient()
      await client.writeBytes(path, utf8Encoder.encode(content), { createDirs: true })
    },

    async readdir(path: string): Promise<DirEntry[]> {
      const client = await getClient()
      const entries = await client.readdir(path)
      return entries.map((e) => ({ name: e.name, isDirectory: e.is_dir }))
    },

    async readLink(path: string): Promise<{ target: string; resolved: string } | null> {
      const client = await getClient()
      const res = await client.readLink(path)
      if (!res.is_symlink || !res.target || !res.resolved) return null
      return { target: res.target, resolved: res.resolved }
    },

    async rename(from: string, to: string): Promise<void> {
      const client = await getClient()
      await client.rename(from, to, { noClobber: true, createDirs: true })
    },

    async remove(path: string): Promise<void> {
      const client = await getClient()
      await client.remove(path)
    }
  }
}
