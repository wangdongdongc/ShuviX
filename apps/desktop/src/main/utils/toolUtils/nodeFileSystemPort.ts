/**
 * 桌面默认执行环境 FileSystemPort 实现 —— 统一经 `shuvix-execd`（SEP v1 `ExecClient`）执行所有底层文件 I/O。
 * 默认使用 `getDefaultExecClient()`（桌面为本机 `local`，外部执行环境模式下为 `remote`）；
 * 特定会话运行环境（如 Unkernel）通过 `createDesktopExecFileSystemPort(getClient)` 注入。
 * 控制面自身 `/config` 与 `/data` 文件请使用 `controlPlaneFileSystemPort`（`controlPlaneFsPort.ts`）。
 */
import { createReadStream } from 'node:fs'
import iconv from 'iconv-lite'
import type { FileSystemPort } from '@shuvix/agent-runtime'
import { createExecFileSystemPort, type ExecClient } from '@shuvix/exec-client'
import { getDefaultExecClient } from '../execd/defaultExecClient'

/** 保留换行、回车、制表与 ANSI ESC；其余 C0/C1 控制字符不直接送进模型输出 */
export const isDisallowedControlCodePoint = (cp: number): boolean =>
  cp === 0 ||
  (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d && cp !== 0x1b) ||
  (cp >= 0x7f && cp <= 0x9f)

/** 局部逐字处理，避免控制字符正则；ANSI ESC 与其他可打印文本一样原样保留 */
export function escapeDisallowedControlChars(text: string): string {
  let result = ''
  let copiedFrom = 0
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i)
    if (!isDisallowedControlCodePoint(cp)) continue
    result += text.slice(copiedFrom, i)
    result += cp === 0 ? '\\0' : `\\x${cp.toString(16).padStart(2, '0')}`
    copiedFrom = i + 1
  }
  return copiedFrom === 0 ? text : result + text.slice(copiedFrom)
}

/** TextDecoder 保留跨 chunk 的未完成多字节序列 */
const LEGACY_DECODER_BATCH_BYTES = 64 * 1024
// iconv-lite 0.7 的 GB18030 低层 decoder 对逐字节四字节序列有边界缺陷；写入前最多保留
// 三字节，使最长的 DBCS 字符不必跨 write。缓冲有 64KB 上限，仍是流式而非整读拼接。
const LEGACY_DECODER_CARRY_BYTES = 3

async function* decodeByteStream(
  stream: AsyncIterable<Uint8Array>,
  encoding: string
): AsyncGenerator<string> {
  const nativeDecoder = /^(?:utf-?8|utf-?16(?:le|be))$/i.test(encoding)
    ? new TextDecoder(encoding)
    : null
  const legacyDecoder = nativeDecoder ? null : iconv.getDecoder(encoding)
  let legacyPending: Buffer = Buffer.alloc(0)

  for await (const raw of stream) {
    let text: string
    if (nativeDecoder) {
      text = nativeDecoder.decode(raw, { stream: true })
    } else {
      const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      legacyPending = legacyPending.length === 0 ? bytes : Buffer.concat([legacyPending, bytes])
      if (legacyPending.length < LEGACY_DECODER_BATCH_BYTES) continue
      const flushLength = legacyPending.length - LEGACY_DECODER_CARRY_BYTES
      text = legacyDecoder!.write(legacyPending.subarray(0, flushLength))
      legacyPending = legacyPending.subarray(flushLength)
    }
    if (text) yield text
  }
  const tail = nativeDecoder
    ? nativeDecoder.decode()
    : legacyDecoder!.write(legacyPending) + (legacyDecoder!.end() ?? '')
  if (tail) yield tail
}

/** 与 readline 的 CRLF/CR/LF 及末尾空行语义对齐，但输入来自已解码 chunk */
async function* splitDecodedLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let pending = ''
  for await (const chunk of chunks) {
    pending += chunk
    let start = 0
    for (let i = 0; i < pending.length; i++) {
      const char = pending[i]
      if (char !== '\n' && char !== '\r') continue
      // chunk 末尾的 CR 等下一块，避免把 CRLF 错分成两个换行
      if (char === '\r' && i + 1 === pending.length) break
      yield pending.slice(start, i)
      if (char === '\r' && pending[i + 1] === '\n') i++
      start = i + 1
    }
    pending = pending.slice(start)
  }
  if (!pending) return
  yield pending.endsWith('\r') ? pending.slice(0, -1) : pending
}

/** 控制面本机文件的流式解码行流（仅用于双容器模式下控制面 `/config` / 文件库文件，不经过 execd） */
export async function* readDecodedControlPlaneTextLines(
  path: string,
  encoding: string,
  escapeControls = false
): AsyncGenerator<string> {
  const rawStream = (async function* (): AsyncGenerator<Uint8Array> {
    for await (const chunk of createReadStream(path)) {
      yield chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)
    }
  })()
  const decoded = decodeByteStream(rawStream, encoding)
  const chunks = escapeControls
    ? (async function* () {
        for await (const chunk of decoded) yield escapeDisallowedControlChars(chunk)
      })()
    : decoded
  yield* splitDecodedLines(chunks)
}

/** 桌面 read 的可选解码行流；经 shuvix-execd 流式读取，不整读文件 */
export async function* readDecodedTextLines(
  path: string,
  encoding: string,
  escapeControls = false,
  getClient: () => Promise<ExecClient> | ExecClient = getDefaultExecClient
): AsyncGenerator<string> {
  const client = await getClient()
  const decoded = decodeByteStream(client.readStream(path), encoding)
  const chunks = escapeControls
    ? (async function* () {
        for await (const chunk of decoded) yield escapeDisallowedControlChars(chunk)
      })()
    : decoded
  yield* splitDecodedLines(chunks)
}

/** 按指定 ExecClient 构造桌面 FileSystemPort（本机与远程运行环境共用同一套实现） */
export function createDesktopExecFileSystemPort(
  getClient: () => Promise<ExecClient> | ExecClient
): FileSystemPort {
  return createExecFileSystemPort(getClient, {
    encodingDecoder: {
      decodeChunks: (chunks, encoding) => decodeByteStream(chunks, encoding),
      decodeFull: (bytes, encoding) =>
        /^(?:utf-?8|utf-?16(?:le|be))$/i.test(encoding)
          ? new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes)
          : iconv.decode(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), encoding)
    }
  })
}

/** 默认执行环境 FileSystemPort（走 getDefaultExecClient -> shuvix-execd） */
export const nodeFileSystemPort: FileSystemPort =
  createDesktopExecFileSystemPort(getDefaultExecClient)
