/**
 * Read 工具 — 读取文件 / 目录 / 网页
 *
 * 架构分层（Data Locality）：
 * - 执行面文件（文本与图片）：全部通过 `shuvix-execd`（`fs.read_text` / `fs.read_image`）
 *   在执行面原地完成编码探测、二进制嗅探、分页截断与图片缩放压缩，控制面只接收最终给模型的轻量结果；
 * - 控制面本地文件（双容器模式下的 `shuvix://file` 或 `/config` 路径）：在控制面原地读取；
 * - 网页 URL（`http://` / `https://`）：走控制面 Electron 内置浏览器（保留用户登录态与隐藏渲染）+
 *   纯 JS `turndown`（GFM）转 Markdown；
 * - PDF / Office / ZIP 等二进制文档：不再由控制面内置转换，拒绝并引导 agent 在执行面经 `bash` 调 CLI 工具处理。
 */

import { mkdir, readFile, writeFile } from 'fs/promises'
import { basename, dirname, join, posix as posixPath } from 'path'
import { nativeImage } from 'electron'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { parseLibraryLink } from '@shuvix/chat-protocol/fileLibrary'
import { SepError } from '@shuvix/exec-client'
import {
  DEFAULT_MAX_BYTES,
  MAX_LINE_LENGTH,
  createFileToolSuite,
  formatReadTextWindow,
  parseImagePixelSize,
  readTextContent,
  type ReadDecoders,
  type ToolResult
} from '@shuvix/agent-runtime'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import type { ReadToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import { formatSize } from '../../shared/node/truncate'
import { getToolResultsDir } from '../utils/paths'
import { readUrlContent } from '../utils/toolUtils/urlFetch'
import { convertWebResponseToMarkdown } from '../utils/toolUtils/htmlToMarkdown'
import { cleanMainContent } from '../utils/toolUtils/mainContent'
import {
  browserReadSession,
  browserReadUserAgent,
  noteReadVisit,
  renderPage
} from '../services/readPageRenderer'
import {
  KNOWN_BINARY_EXTENSIONS,
  IMAGE_MIME_BY_EXT,
  detectTextFile
} from '../utils/toolUtils/binaryDetect'
import {
  controlPlaneFileSystemPort,
  isControlPlanePath
} from '../utils/toolUtils/controlPlaneFsPort'
import { TOOL_ABORTED, type ToolContext } from '../services/toolContext'
import { isToolRemoteExecEnv, resolveToolExecEnv, toolRuntimeEnvId } from './toolExecEnv'
import { makeDesktopFileToolDeps, READ_DESCRIPTION } from './fileToolDeps'
import { registerBuiltinTool } from '../services/toolRegistry'
import { ReadParamsSchema } from '@shuvix/agent-runtime'
import { t } from '../i18n'
import { createLogger } from '../logger'

const log = createLogger('Tool:read')

/** 工具返回结果类型别名 */
type ReadResult = ToolResult<ReadToolDetails>

/** 检测是否为 HTTP/HTTPS URL */
function isUrl(path: string): boolean {
  return /^https?:\/\//i.test(path)
}

/**
 * 远端 / Unkernel 执行环境下，判断目标是否位于控制面本地文件系统：
 * - 文件库链接（`shuvix://file/<id>`）恒在控制面本地（即使会话运行在 Unkernel VM 中）；
 * - 双容器外部默认 `shuvix-execd`（`envId === 'host'`）下，控制面 `/config`、`/data` 与内置目录路径原地读写；
 * - 桌面本机模式下控制面与执行面同机，统一走 `shuvix-execd`；非默认运行环境的普通路径恒走对应 `execd`。
 */
function isControlPlaneLocal(sessionId: string, portPath: string, displayPath?: string): boolean {
  if (!isToolRemoteExecEnv(sessionId)) return false
  if (displayPath && parseLibraryLink(displayPath) !== null) return true
  return toolRuntimeEnvId(sessionId) === HOST_ENVIRONMENT_ID && isControlPlanePath(portPath)
}

function isExecCancelError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err instanceof SepError && (err.code === 'CANCELLED' || err.code === 'ECANCELED')) {
    return true
  }
  const code = (err as { code?: unknown } | null)?.code
  return code === 'CANCELLED' || code === 'ECANCELED'
}

/** 控制面本地图片（URL 下载图 / 双容器下控制面文件库图片）压缩常量，与 `shuvix-execd` `read_ops.rs` 一致 */
const MAX_IMAGE_WIDTH = 1024
const PROVIDER_MAX_LONG_EDGE = 1568
const PROVIDER_MAX_PIXELS = 1_150_000
const MIN_TOKEN_SAVING_RATIO = 0.15
const MAX_IMAGE_BYTES = 1 * 1024 * 1024
const JPEG_QUALITY_STEPS: readonly number[] = [85, 75, 65, 55]
const EXTRA_DOWNSCALE_STEPS: readonly number[] = [0.75, 0.5]

function rawImageTokens(width: number, height: number): number {
  return Math.ceil((width * height) / 750)
}

function effectiveImageTokens(width: number, height: number): number {
  const scale = Math.min(
    1,
    PROVIDER_MAX_LONG_EDGE / Math.max(width, height),
    Math.sqrt(PROVIDER_MAX_PIXELS / (width * height))
  )
  if (scale >= 1) return rawImageTokens(width, height)
  return rawImageTokens(Math.round(width * scale), Math.round(height * scale))
}

function planDownscale(width: number, height: number): { width: number; height: number } | null {
  if (width <= 0 || height <= 0) return null
  const targetWidth = Math.min(width, MAX_IMAGE_WIDTH)
  if (targetWidth >= width) return null
  const targetHeight = Math.max(1, Math.round((height * targetWidth) / width))
  const before = effectiveImageTokens(width, height)
  const after = effectiveImageTokens(targetWidth, targetHeight)
  if (after > before * (1 - MIN_TOKEN_SAVING_RATIO)) return null
  return { width: targetWidth, height: targetHeight }
}

/** 派生图文件名去重计数器 —— 同一毫秒内的两次压缩读不该抢同一个文件名 */
let derivedImageSeq = 0

/**
 * 把「模型实际收到的那一份」图落盘到控制面供 UI 内联展示（失败返回 undefined，不影响 read 本身）。
 */
async function persistModelImage(
  sessionId: string,
  bytes: Buffer,
  ext = 'jpg'
): Promise<string | undefined> {
  if (!sessionId) return undefined
  try {
    const dir = getToolResultsDir(sessionId)
    await mkdir(dir, { recursive: true })
    const filePath = join(dir, `read-image-${Date.now()}-${derivedImageSeq++}.${ext}`)
    await writeFile(filePath, bytes)
    return filePath
  } catch (err) {
    log.warn(
      `readImage: persist derived image failed — ${err instanceof Error ? err.message : String(err)}`
    )
    return undefined
  }
}

const FULL_PAGE_CAP_HINT =
  ' — full-page capture, downscaled by the model provider; text may be unreadable.' +
  ' Capture the viewport or a single element if you need to read it.'

/**
 * 控制面原地图片处理：仅用于已在控制面内存/磁盘上的图片（网页 URL 图片、双容器模式下的控制面文件库图片）。
 * 执行面图片走 `readExecutionImage` → `shuvix-execd` `fs.read_image`，绝不把远端原图拉回控制面再缩放。
 */
async function controlPlaneImageResult(input: {
  buffer: Buffer
  label: string
  ext: string
  mimeType: string
  sessionId: string
  sourcePath?: string
  url?: string
}): Promise<ReadResult> {
  const { buffer, label: displayPath, ext, mimeType, sessionId, sourcePath, url } = input
  const fileSize = buffer.length
  const format = ext.slice(1).toUpperCase()
  const pixelSize = parseImagePixelSize(buffer)
  const source = url ? { url } : {}

  const directOutput = async (hint = ''): Promise<ReadResult> => {
    const dims = pixelSize ? ` ${pixelSize.width}×${pixelSize.height}` : ''
    const path = sourcePath ?? (await persistModelImage(sessionId, buffer, ext.slice(1)))
    return {
      content: [
        { type: 'image' as const, data: buffer.toString('base64'), mimeType },
        { type: 'text' as const, text: `Image: ${displayPath} (${format}${dims})${hint}` }
      ],
      details: {
        type: 'read',
        fileSize,
        format,
        truncated: false,
        ...source,
        ...(path ? { image: { path, bytes: fileSize, ...(pixelSize ?? {}) } } : {})
      }
    }
  }

  const plan = pixelSize ? planDownscale(pixelSize.width, pixelSize.height) : null
  if (!plan && fileSize <= MAX_IMAGE_BYTES) {
    const capped =
      sourcePath && pixelSize && pixelSize.width > MAX_IMAGE_WIDTH ? FULL_PAGE_CAP_HINT : ''
    return directOutput(capped)
  }

  const img = nativeImage.createFromBuffer(buffer)
  if (img.isEmpty()) {
    if (fileSize <= MAX_IMAGE_BYTES) {
      log.warn(`readImage: ${displayPath} — decode failed, passing original bytes through`)
      return directOutput()
    }
    throw new Error(
      `Image too large (${formatSize(fileSize)}) and cannot be decoded for compression: ${displayPath}`
    )
  }
  const { width: origW, height: origH } = img.getSize()
  const baseWidth = (plan ?? planDownscale(origW, origH))?.width ?? origW

  for (const factor of [1, ...EXTRA_DOWNSCALE_STEPS]) {
    const targetWidth = Math.max(1, Math.round(baseWidth * factor))
    const working = targetWidth < origW ? img.resize({ width: targetWidth, quality: 'good' }) : img
    for (const quality of JPEG_QUALITY_STEPS) {
      const jpeg = working.toJPEG(quality)
      if (jpeg.length > MAX_IMAGE_BYTES) continue

      const { width: newW, height: newH } = working.getSize()
      const resized = newW !== origW || newH !== origH
      log.info(
        `readImage: ${displayPath} — ${format} ${origW}×${origH} ${formatSize(fileSize)} → ` +
          `JPEG ${newW}×${newH} ${formatSize(jpeg.length)} (quality ${quality}), ` +
          `~${effectiveImageTokens(origW, origH)} → ~${effectiveImageTokens(newW, newH)} tokens`
      )
      const derivedPath = await persistModelImage(sessionId, jpeg)
      return {
        content: [
          { type: 'image' as const, data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
          {
            type: 'text' as const,
            text:
              `Image: ${displayPath} (JPEG ${newW}×${newH}` +
              (resized ? `, downscaled from ${origW}×${origH})` : ')')
          }
        ],
        details: {
          type: 'read',
          fileSize: jpeg.length,
          format: 'JPEG',
          truncated: true,
          ...source,
          ...(derivedPath
            ? { image: { path: derivedPath, width: newW, height: newH, bytes: jpeg.length } }
            : {})
        }
      }
    }
  }

  throw new Error(
    `Image too large to compress under ${formatSize(MAX_IMAGE_BYTES)}: ${displayPath} ` +
      `(${formatSize(fileSize)}, ${origW}×${origH}). Re-capture with a narrower viewport or target a single element (browser devtools_action="snapshot" + uid).`
  )
}

/**
 * 执行面图片读取：经 `shuvix-execd` `fs.read_image` 在执行面完成缩放与 JPEG 压缩，
 * 仅把最终 ≤1MB 的模型图片字节回传控制面。
 */
async function readImage(
  absolutePath: string,
  displayPath: string,
  ext: string,
  sessionId: string,
  signal?: AbortSignal
): Promise<ReadResult> {
  if (signal?.aborted) throw new Error(TOOL_ABORTED)
  if (isControlPlaneLocal(sessionId, absolutePath, displayPath)) {
    const buffer = await readFile(absolutePath)
    return controlPlaneImageResult({
      buffer,
      label: displayPath,
      ext,
      mimeType: IMAGE_MIME_BY_EXT[ext] ?? 'image/png',
      sessionId,
      sourcePath: absolutePath
    })
  }

  const execEnv = await resolveToolExecEnv(sessionId)
  let img: Awaited<ReturnType<typeof execEnv.client.readImage>>
  try {
    img = await execEnv.client.readImage(absolutePath, {
      maxWidth: MAX_IMAGE_WIDTH,
      maxBytes: MAX_IMAGE_BYTES,
      minTokenSavingRatio: MIN_TOKEN_SAVING_RATIO,
      signal
    })
  } catch (err) {
    if (isExecCancelError(err, signal)) throw new Error(TOOL_ABORTED)
    throw err
  }
  const bytes = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength)

  if (img.decode_fallback) {
    log.warn(`readImage: ${displayPath} — decode failed on execd, passing original bytes through`)
  } else if (
    img.reencoded &&
    img.original_width &&
    img.original_height &&
    img.width &&
    img.height
  ) {
    log.info(
      `readImage: ${displayPath} — ${ext.slice(1).toUpperCase()} ${img.original_width}×${img.original_height} ` +
        `${formatSize(img.original_bytes)} → ${img.format} ${img.width}×${img.height} ${formatSize(img.bytes)}, ` +
        `~${effectiveImageTokens(img.original_width, img.original_height)} → ~${effectiveImageTokens(img.width, img.height)} tokens`
    )
  }

  // 本机直出直接指向原文件；压缩重编码或远端执行面则把已到手的 ≤1MB 字节落盘一份供 UI 内联展示
  const persistExt = img.format.toLowerCase() === 'jpeg' ? 'jpg' : ext.slice(1) || 'png'
  const previewPath =
    !img.reencoded && !execEnv.isRemote
      ? absolutePath
      : await persistModelImage(sessionId, bytes, persistExt)

  const dims = img.width && img.height ? ` ${img.width}×${img.height}` : ''
  let text: string
  if (img.reencoded) {
    text =
      `Image: ${displayPath} (${img.format}${dims}` +
      (img.resized && img.original_width && img.original_height
        ? `, downscaled from ${img.original_width}×${img.original_height})`
        : ')')
  } else {
    const hint = img.full_page_capped ? FULL_PAGE_CAP_HINT : ''
    text = `Image: ${displayPath} (${img.format}${dims})${hint}`
  }

  return {
    content: [
      { type: 'image' as const, data: bytes.toString('base64'), mimeType: img.mime_type },
      { type: 'text' as const, text }
    ],
    details: {
      type: 'read',
      fileSize: img.bytes,
      format: img.format,
      truncated: img.reencoded,
      ...(previewPath
        ? {
            image: {
              path: previewPath,
              bytes: img.bytes,
              ...(img.width && img.height ? { width: img.width, height: img.height } : {})
            }
          }
        : {})
    }
  }
}

/**
 * 执行面文本读取：经 `shuvix-execd` `fs.read_text` 在执行面完成编码探测、二进制判断、
 * 分页跳过与字节/单行截断，只把目标窗口回传控制面。
 * 双容器下控制面本地路径（如 `shuvix://file` 或 `/config`）原地走控制面 fs。
 */
async function readText(
  portPath: string,
  displayPath: string,
  params: { offset?: number; limit?: number },
  fileSize: number,
  sessionId: string,
  signal?: AbortSignal
): Promise<ReadResult | 'binary'> {
  if (signal?.aborted) throw new Error(TOOL_ABORTED)
  if (isControlPlaneLocal(sessionId, portPath, displayPath)) {
    const detected = await detectTextFile(portPath, fileSize)
    if (detected.kind === 'binary') return 'binary'
    return readTextContent(
      controlPlaneFileSystemPort,
      portPath,
      { ...params, path: displayPath },
      fileSize,
      {
        lines: detected.readLines(),
        encoding: detected.encoding,
        escapedControlChars: detected.escapedControlChars,
        headerNote: detected.headerNote
      }
    )
  }

  const execEnv = await resolveToolExecEnv(sessionId)
  let res: Awaited<ReturnType<typeof execEnv.client.readText>>
  try {
    res = await execEnv.client.readText(portPath, {
      offset: params.offset,
      limit: params.limit,
      maxBytes: DEFAULT_MAX_BYTES,
      maxLineChars: MAX_LINE_LENGTH,
      signal
    })
  } catch (err) {
    if (isExecCancelError(err, signal)) throw new Error(TOOL_ABORTED)
    throw err
  }
  if (res.kind === 'binary') return 'binary'

  return formatReadTextWindow({
    displayPath,
    fileSize: res.file_size,
    lines: res.lines ?? [],
    offset: res.offset,
    requestedRange: Boolean(params.offset || params.limit),
    totalLines: res.total_lines,
    truncatedByBytes: res.truncated_by_bytes,
    hasMoreLines: res.has_more_lines,
    maxBytes: DEFAULT_MAX_BYTES,
    encoding: res.encoding,
    escapedControlChars: res.escaped_control_chars,
    headerNote: res.header_note
  })
}

/**
 * 文件不存在时从父目录模糊匹配近似文件名（本机与远端执行面统一经 `execd.readdir` 完成）。
 */
async function suggestSimilarForSession(
  portPath: string,
  sessionId: string,
  maxResults = 3
): Promise<string[]> {
  try {
    const usePosix = isToolRemoteExecEnv(sessionId) && !isControlPlaneLocal(sessionId, portPath)
    const dir = usePosix ? posixPath.dirname(portPath) : dirname(portPath)
    const base = (usePosix ? posixPath.basename(portPath) : basename(portPath)).toLowerCase()
    const entries = isControlPlaneLocal(sessionId, portPath)
      ? (await controlPlaneFileSystemPort.readdir(dir)).map((e) => e.name)
      : (await (await resolveToolExecEnv(sessionId)).client.readdir(dir)).map((e) => e.name)
    return entries
      .filter((name) => {
        const lower = name.toLowerCase()
        return lower.includes(base) || base.includes(lower)
      })
      .map((name) => (usePosix ? posixPath.join(dir, name) : join(dir, name)))
      .slice(0, maxResults)
  } catch {
    return []
  }
}

/** URL 下载到的图片：字节已在控制面内存中，直接原地缩放并落盘一份给 UI */
async function readUrlImage(
  bytes: Buffer,
  mimeType: string,
  url: string,
  sessionId: string
): Promise<ReadResult> {
  const ext = Object.entries(IMAGE_MIME_BY_EXT).find(([, mime]) => mime === mimeType)?.[0] ?? '.png'
  return controlPlaneImageResult({ buffer: bytes, label: url, ext, mimeType, sessionId, url })
}

/**
 * URL 抓取：复用控制面内置浏览器的网络栈（用户的 cookie 和登录状态）、
 * 隐藏页面渲染和纯 JS `turndown`（GFM）Markdown 转换。读过的地址记进浏览历史。
 */
async function readUrl(
  url: string,
  signal: AbortSignal | undefined,
  sessionId: string
): Promise<ReadResult> {
  log.info(`Fetching URL: ${url}`)
  await noteReadVisit(sessionId, url)
  const browserSession = await browserReadSession()
  return readUrlContent(url, {
    fetch: (input, init) => browserSession.fetch(input, init),
    convert: (response) => convertWebResponseToMarkdown(response),
    render: renderPage,
    clean: cleanMainContent,
    readImage: (bytes, mimeType, imageUrl) => readUrlImage(bytes, mimeType, imageUrl, sessionId),
    userAgent: await browserReadUserAgent(),
    signal,
    abortError: TOOL_ABORTED
  })
}

/**
 * 桌面 read 内容解码器：
 * - 执行面文本与图片直通 `shuvix-execd`（`fs.read_text` / `fs.read_image`）；
 * - 控制面 URL 走内置浏览器 + `turndown`；
 * - 已知二进制（含 PDF / Office / ZIP）直接拒绝并引导 agent 用执行面 CLI 工具处理。
 */
const makeReadDecoders = (ctx: ToolContext): ReadDecoders => ({
  isUrl,
  readUrl: (url, signal) => readUrl(url, signal, ctx.sessionId),
  imageMimeByExt: IMAGE_MIME_BY_EXT,
  readImage: (portPath, displayPath, ext, _fileSize, signal) =>
    readImage(portPath, displayPath, ext, ctx.sessionId, signal),
  readImageBytes: (bytes, displayPath, ext) =>
    controlPlaneImageResult({
      buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      label: displayPath,
      ext,
      mimeType: IMAGE_MIME_BY_EXT[ext] ?? 'image/png',
      sessionId: ctx.sessionId
    }),
  knownBinaryExtensions: KNOWN_BINARY_EXTENSIONS,
  readText: (portPath, displayPath, params, fileSize, signal) =>
    readText(portPath, displayPath, params, fileSize, ctx.sessionId, signal),
  suggestSimilar: (portPath) => suggestSimilarForSession(portPath, ctx.sessionId)
})

/** 构建桌面 read 工具实例（共享套件 + 桌面 deps + 桌面解码器） */
export const makeReadTool = (ctx: ToolContext): ReturnType<typeof createFileToolSuite>['read'] =>
  createFileToolSuite(makeDesktopFileToolDeps(ctx, makeReadDecoders(ctx))).read

registerBuiltinTool({
  name: 'read',
  group: 'general',
  execution: 'runtime',
  getLabel: () => t(BUILTIN_TOOL_PRESENTATIONS.read.labelKey),
  getHint: () => t('tool.readHint'),
  factory: (ctx) => makeReadTool(ctx),
  presentation: BUILTIN_TOOL_PRESENTATIONS.read.presentation,
  describe: () => ({ description: READ_DESCRIPTION, parameters: ReadParamsSchema })
})
