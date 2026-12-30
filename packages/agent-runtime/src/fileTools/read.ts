/**
 * 共享 read 内核 —— 纯文本流式读取（行号/分页/单行截断/字节上限）+ 目录列表。
 * 从桌面 read.ts 的 readTextFile / readDirectory 逐字搬出，fs → 注入的 FileSystemPort。
 * （富文本转换 / 图片 / URL / 二进制探测等分支仍由各宿主在外层编排。）
 */
import type { ToolResult } from '../tools/toolResult'
import type { ReadToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { FileSystemPort } from './port'
import { truncateLine, formatSize, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES } from './truncate'

type ReadResult = ToolResult<ReadToolDetails>

const encoder = new TextEncoder()
const byteLen = (s: string): number => encoder.encode(s).length

export interface ReadTextParams {
  /** 展示用路径（行首信息/提示里用） */
  path: string
  offset?: number
  limit?: number
}

/** 宿主可选提供的已解码文本源与展示元数据；缺省仍是 port 的 UTF-8 行流 */
export interface ReadTextContentOptions {
  lines?: AsyncIterable<string>
  encoding?: string
  escapedControlChars?: boolean
  /** 追加在 File 头后的简洁说明（编码 / 混合文本修复） */
  headerNote?: string
}

export interface FormatReadTextWindowInput {
  displayPath: string
  fileSize: number
  lines: string[]
  offset: number
  requestedRange: boolean
  /** 精确总行数；大文件跳过末尾计数时为 undefined */
  totalLines?: number
  truncatedByBytes: boolean
  hasMoreLines: boolean
  maxBytes?: number
  encoding?: string
  escapedControlChars?: boolean
  headerNote?: string
}

/**
 * 将已经完成分页与单行截断的文本窗口格式化为统一的 read 工具输出。
 * 既服务于流式 readTextContent，也服务于执行面 `shuvix-execd` 的 `fs.read_text` 单次 RPC 返回值。
 */
export function formatReadTextWindow(input: FormatReadTextWindowInput): ReadResult {
  const {
    displayPath,
    fileSize,
    lines: raw,
    offset,
    requestedRange,
    totalLines,
    truncatedByBytes,
    hasMoreLines,
    encoding,
    escapedControlChars,
    headerNote
  } = input
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES
  const hasLines = raw.length > 0
  const lastReadLine = hasLines ? offset + raw.length - 1 : offset
  const nextOffset = hasLines ? lastReadLine + 1 : offset + 1
  const truncated = hasMoreLines || truncatedByBytes

  // 行号宽度对齐：总行数未知（超大文件）时按本次最后一行号算宽度
  const padWidth = String(totalLines ?? Math.max(1, lastReadLine)).length

  const numbered = raw.map((line, i) => {
    const lineNum = offset + i
    return `${String(lineNum).padStart(padWidth, ' ')}│${line}`
  })

  let text = numbered.join('\n')

  if (truncatedByBytes) {
    if (hasLines) {
      text += `\n\n(Output capped at ${formatSize(maxBytes)}. Showing lines ${offset}-${lastReadLine}. Use offset=${nextOffset} to continue.)`
    } else {
      text += `\n\n(Output capped at ${formatSize(maxBytes)}. Line ${offset} exceeds limit; use offset=${nextOffset} to skip.)`
    }
  } else if (hasMoreLines) {
    if (!hasLines) {
      text += `\n\n(No lines returned at offset ${offset}. Use offset=${nextOffset} to continue.)`
    } else if (totalLines !== undefined) {
      text += `\n\n(Showing lines ${offset}-${lastReadLine} of ${totalLines}. Use offset=${nextOffset} to continue.)`
    } else {
      text += `\n\n(Showing lines ${offset}-${lastReadLine}, more lines follow. Use offset=${nextOffset} to continue.)`
    }
  } else {
    text += `\n\n(End of file - total ${totalLines ?? (hasLines ? lastReadLine : 0)} lines)`
  }

  const sizeInfo =
    totalLines !== undefined
      ? `${totalLines} lines, ${formatSize(fileSize)}`
      : `large file, ${formatSize(fileSize)}`
  const header = `File: ${displayPath} (${sizeInfo})` + (headerNote ? ` — ${headerNote}` : '')
  if (requestedRange && hasLines) {
    text = `${header}\nShowing: lines ${offset}-${lastReadLine}\n\n${text}`
  } else {
    text = `${header}\n\n${text}`
  }

  return {
    content: [{ type: 'text' as const, text }],
    details: {
      type: 'read',
      ...(totalLines !== undefined ? { totalLines } : {}),
      fileSize,
      truncated,
      ...(encoding ? { encoding } : {}),
      ...(escapedControlChars ? { escapedControlChars: true } : {})
    }
  }
}

/**
 * 纯文本：按行流式读取（行号、分页、单行截断、字节上限）。
 * readPath 交给 port 解释；displayPath（params.path）用于输出文案。
 */
export async function readTextContent(
  port: FileSystemPort,
  readPath: string,
  params: ReadTextParams,
  fileSize: number,
  options?: ReadTextContentOptions
): Promise<ReadResult> {
  const limit = params.limit ?? DEFAULT_MAX_LINES
  const offset = params.offset ?? 1
  const start = offset - 1
  const raw: string[] = []
  let bytes = 0
  let lines = 0
  let truncatedByBytes = false
  let hasMoreLines = false

  for await (const text of options?.lines ?? port.readTextLines(readPath)) {
    lines += 1
    if (lines <= start) continue

    if (raw.length >= limit) {
      hasMoreLines = true
      continue
    }

    // 单行截断（minified JS/CSS 等场景）
    const line = truncateLine(text)
    const size = byteLen(line) + (raw.length > 0 ? 1 : 0)
    if (bytes + size > DEFAULT_MAX_BYTES) {
      truncatedByBytes = true
      hasMoreLines = true
      break
    }

    raw.push(line)
    bytes += size
  }

  return formatReadTextWindow({
    displayPath: params.path,
    fileSize,
    lines: raw,
    offset,
    requestedRange: Boolean(params.offset || params.limit),
    totalLines: lines,
    truncatedByBytes,
    hasMoreLines,
    encoding: options?.encoding,
    escapedControlChars: options?.escapedControlChars,
    headerNote: options?.headerNote
  })
}

/** 目录读取：列出条目（目录加 / 后缀），排序，支持 offset/limit 分页 */
export async function readDirContent(
  port: FileSystemPort,
  readPath: string,
  params: ReadTextParams
): Promise<ReadResult> {
  const dirents = await port.readdir(readPath)
  const entries = dirents.map((d) => (d.isDirectory ? d.name + '/' : d.name))
  entries.sort((a, b) => a.localeCompare(b))

  const limit = params.limit ?? DEFAULT_MAX_LINES
  const offset = params.offset ?? 1
  const start = offset - 1
  const sliced = entries.slice(start, start + limit)
  const total = entries.length
  const shown = sliced.length
  const endIndex = start + shown
  const truncated = endIndex < total

  let text = `Directory: ${params.path} (${total} entries)\n`
  if (params.offset || params.limit) {
    text += `Showing: entries ${offset}-${offset + shown - 1}\n`
  }
  text += '\n' + sliced.join('\n')
  text +=
    '\n\n' +
    (truncated
      ? `(Showing ${shown} of ${total} entries. Use offset=${endIndex + 1} to continue.)`
      : `(${total} entries)`)

  return {
    content: [{ type: 'text' as const, text }],
    details: { type: 'read', totalEntries: total, truncated }
  }
}
