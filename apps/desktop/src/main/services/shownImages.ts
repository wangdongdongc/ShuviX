/**
 * 摆给用户看的图（`show_image` 工具与带图提议共用，设计稿 docs/show-image-design.md §4）—— agent 交本机文件路径，
 * 这里把它快照进 `<userData>/shown/<会话 id>/`，交回写进工具结果 `details` 的 `ShownImage`。
 *
 * 三条要点，改动前先读：
 *
 * 1. **没有权限点**（2026-11-01 用户裁决）：用户看自己的图不需要权限，模型看才需要。这里不报客体、不判断、不询问，
 *    所以带图提议照样立刻返回，没人在场的运行里也能用。模型从结果里只得到：文件在不在、是不是图、宽高。
 * 2. **快照在会话权限表之外**：这是「不成为模型读文件的旁路」的全部保证。快照目录若是权限表里的一行（像
 *    `tool_results/<id>`），「摆一张权限表外的图、再 read 快照」就绕过了外部路径询问。
 * 3. **历史记会话内的文件名**（`<sha256>.<ext>`），不记绝对路径：分支把整个目录拷过去（`copyShownImages`），历史照常
 *    显示；同一会话里同一份内容只存一份。
 *
 * 位图（PNG / JPEG / WebP）由执行面 `fs.read_image` 原地缩至长边 ≤2048px、≤4MB 后再传回控制面保存单份展示快照
 * （不再拉回大图原图、不在控制面解码缩放，也不写双份 `original`）；GIF 不缩（缩了丢动画），SVG 不缩。
 */
import { createHash } from 'crypto'
import { cpSync, existsSync, rmSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import { basename, join, posix as posixPath } from 'path'
import type { ExecClient } from '@shuvix/exec-client'
import { parseImagePixelSize } from '@shuvix/agent-runtime'
import {
  isShownImageFile,
  SHOW_IMAGE_LIMITS,
  SHOWN_IMAGE_FORMAT_NAMES,
  SHOWN_IMAGE_FORMATS,
  shownImageFileOfRef,
  type ShownImageFormat
} from '@shuvix/chat-protocol/shownImages'
import type { ShownImage } from '@shuvix/chat-protocol/types/chatMessage'
import { getShownImagesDir, isSafeSessionId } from '../utils/paths'
import { resolveReadPath } from '../utils/toolUtils/pathUtils'
import { getDefaultExecClient } from '../utils/execd/defaultExecClient'
import { formatSize } from '../../shared/node/truncate'
import { recordSessionFiles } from './fileLibrary'
import { createLogger } from '../logger'

const log = createLogger('ShownImages')

/** 展示图的长边上限（像素） */
export const DISPLAY_MAX_EDGE = 2048
/** 展示图重编码后的字节上限 */
export const DISPLAY_MAX_BYTES = 4 * 1024 * 1024

/** 认 SVG 时看开头多少字节 */
const SVG_SNIFF_BYTES = 4096

/** 按文件头认格式（不看扩展名）；不是能摆的图 → undefined */
export function sniffShownImageFormat(bytes: Uint8Array): ShownImageFormat | undefined {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return 'png'
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length >= 6) {
    const head = String.fromCharCode(...b.subarray(0, 6))
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif'
  }
  if (
    b.length >= 12 &&
    String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...b.subarray(8, 12)) === 'WEBP'
  ) {
    return 'webp'
  }
  // SVG 是文本：去掉 BOM、前导空白，以及前面的 XML 声明 / 处理指令 / 注释 / SVG 自己的 doctype，第一个元素得是
  // <svg ——「开头几 KB 里出现过 <svg」不算（一页 HTML 里内嵌一张 SVG 不是 SVG 文件，`<!doctype html>` 不跳）
  let text = Buffer.from(b.subarray(0, SVG_SNIFF_BYTES))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .toLowerCase()
  for (;;) {
    text = text.trimStart()
    const end = text.startsWith('<?')
      ? text.indexOf('?>') + 2
      : text.startsWith('<!--')
        ? text.indexOf('-->') + 3
        : text.startsWith('<!doctype svg')
          ? doctypeEnd(text)
          : -1
    if (end <= 1) break
    text = text.slice(end)
  }
  return text.startsWith('<svg') ? 'svg' : undefined
}

/** `<!doctype svg …>` 的结尾（带内部子集 `[ … ]` 的也认）；没写完 → -1 */
function doctypeEnd(text: string): number {
  const bracket = text.indexOf('[')
  const close = text.indexOf('>')
  if (bracket !== -1 && bracket < close) {
    const subsetEnd = text.indexOf(']', bracket)
    if (subsetEnd === -1) return -1
    const after = text.indexOf('>', subsetEnd)
    return after === -1 ? -1 : after + 1
  }
  return close === -1 ? -1 : close + 1
}

/** 要摆的一张图：路径 + 出错时给模型看的位置（`images[1].path` / `suggestions[0].image`） */
export interface PresentImageRequest {
  path: string
  label: string
}

/** fs.read_image 的 format（"JPEG" | "PNG" | "WEBP" | …）→ ShownImage 快照扩展名格式 */
function shownFormatFromExecImage(format: string, fallback: ShownImageFormat): ShownImageFormat {
  switch (format.toUpperCase()) {
    case 'JPEG':
    case 'JPG':
      return 'jpg'
    case 'PNG':
      return 'png'
    case 'WEBP':
      return 'webp'
    case 'GIF':
      return 'gif'
    default:
      return fallback
  }
}

/** 字节 → 快照文件名（内容寻址） */
function snapshotName(bytes: Buffer, format: ShownImageFormat): string {
  return `${createHash('sha256').update(bytes).digest('hex')}.${format}`
}

/** 写一份快照（同名已在 = 同一份内容，不再写） */
async function writeSnapshot(dir: string, name: string, bytes: Buffer): Promise<void> {
  const target = join(dir, name)
  if (existsSync(target)) return
  await mkdir(dir, { recursive: true })
  await writeFile(target, bytes)
}

/** 经 execClient 流式透传整张图（仅 SVG / GIF），带累计字节上限门控 */
async function readPassthroughBytes(
  execClient: ExecClient,
  source: string,
  label: string
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of execClient.readStream(source)) {
    total += chunk.byteLength
    if (total > SHOW_IMAGE_LIMITS.maxBytes) {
      throw new Error(
        `${label}: ${source} exceeds limit ${formatSize(SHOW_IMAGE_LIMITS.maxBytes)} (${SHOW_IMAGE_LIMITS.maxBytes} bytes)`
      )
    }
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.concat(chunks)
}

/**
 * 快照这几张图，交回与请求同序的 `ShownImage`。任何一张有问题（不存在、不是文件、太大、不是能摆的图）就抛，消息是
 * 给模型读的、可以照着改 —— 调用方据此整次失败，不留半截卡片。
 *
 * 本机与远端统一走 `execClient`：位图在执行面原地缩至 ≤2048px / ≤4MB 后只回展示字节（SVG / GIF 原样流式透传），
 * 控制面只写一份内容寻址快照，不落原图、不依赖 Electron nativeImage。
 */
export async function presentImages(params: {
  sessionId: string
  workingDirectory: string
  images: readonly PresentImageRequest[]
  execClient?: ExecClient
  /** true 时相对路径按远端 POSIX 工作目录解析；缺省按本机路径解析（resolveReadPath 处理 NFD / 弯引号变体） */
  isRemote?: boolean
}): Promise<ShownImage[]> {
  const { sessionId, workingDirectory, images, isRemote } = params
  if (!isSafeSessionId(sessionId)) throw new Error('This session cannot show images.')
  const execClient = params.execClient ?? (await getDefaultExecClient())
  const dir = getShownImagesDir(sessionId)
  const out: ShownImage[] = []
  for (const { path, label } of images) {
    const resolved = isRemote
      ? posixPath.isAbsolute(path)
        ? posixPath.normalize(path)
        : posixPath.resolve(workingDirectory, path)
      : resolveReadPath(path, workingDirectory)

    let source: string
    try {
      source = await execClient.realpath(resolved)
    } catch {
      throw new Error(`${label}: no such file: ${resolved}`)
    }
    try {
      const info = await execClient.stat(source)
      if (!info.exists) throw new Error(`${label}: no such file: ${source}`)
      if (!info.is_file) throw new Error(`${label}: not a file: ${source}`)
      const sizeBytes = info.size ?? 0
      if (sizeBytes > SHOW_IMAGE_LIMITS.maxBytes) {
        // 带上字节数：刚过上限的文件按 formatSize 四舍五入会和上限写成同一个数
        throw new Error(
          `${label}: ${source} is ${formatSize(sizeBytes)} (${sizeBytes} bytes); the limit is ${formatSize(SHOW_IMAGE_LIMITS.maxBytes)} (${SHOW_IMAGE_LIMITS.maxBytes} bytes)`
        )
      }

      // 只拉 4 KiB 文件头嗅探格式：非图片在这里立刻拒绝，绝不整读回控制面
      const head =
        sizeBytes === 0
          ? new Uint8Array(0)
          : (await execClient.readBytes(source, 0, Math.min(sizeBytes, 4096))).data
      const sniffed = sniffShownImageFormat(head)
      if (!sniffed) {
        throw new Error(`${label}: ${source} is not a ${SHOWN_IMAGE_FORMAT_NAMES} image`)
      }

      let bytes: Buffer
      let outFormat: ShownImageFormat
      let size: { width: number; height: number } | null
      if (sniffed === 'svg' || sniffed === 'gif') {
        bytes = await readPassthroughBytes(execClient, source, label)
        outFormat = sniffed
        size = sniffed === 'gif' ? parseImagePixelSize(bytes) : null
      } else {
        const img = await execClient.readImage(source, {
          maxEdge: DISPLAY_MAX_EDGE,
          maxBytes: DISPLAY_MAX_BYTES,
          minTokenSavingRatio: 0,
          preservePng: sniffed === 'png',
          maxOriginalBytes: SHOW_IMAGE_LIMITS.maxBytes
        })
        bytes = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength)
        // passthrough 时 fs.read_image 的 format 可能按扩展名给（如 pic.jpg 装的 PNG），以嗅探格式为准；
        // 只有重编码产物才由编码器决定输出格式（PNG 或 JPEG）
        outFormat = img.reencoded ? shownFormatFromExecImage(img.format, sniffed) : sniffed
        size =
          img.width && img.height
            ? { width: img.width, height: img.height }
            : parseImagePixelSize(bytes)
      }

      const fileName = snapshotName(bytes, outFormat)
      await writeSnapshot(dir, fileName, bytes)
      out.push({
        file: fileName,
        source,
        mimeType: SHOWN_IMAGE_FORMATS[outFormat],
        ...(size ? { width: size.width, height: size.height } : {}),
        bytes: bytes.length
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(message.startsWith(`${label}:`) ? message : `${label}: ${message}`)
    }
  }
  // 摆出来的图登记进文件库（留在快照目录，不复制），挂在这条会话上 —— 时间线上看得到；登记的是展示快照
  try {
    recordSessionFiles(
      sessionId,
      'shown',
      out.map((image) => ({
        path: join(dir, image.file),
        name: basename(image.source)
      }))
    )
  } catch (err) {
    log.warn(`登记进文件库失败：${err instanceof Error ? err.message : String(err)}`)
  }
  return out
}

/** 一条会话里一张快照的绝对路径；会话 id 或文件名形状不对 → undefined（当作不存在） */
export function shownImageFilePath(sessionId: string, file: string): string | undefined {
  if (!isSafeSessionId(sessionId) || !isShownImageFile(file)) return undefined
  return join(getShownImagesDir(sessionId), file)
}

/** `shown:<file>` 引用 → 绝对路径；不是这种引用 → undefined（调用方照普通路径解析） */
export function shownImagePathOfRef(sessionId: string, path: string): string | undefined {
  const file = shownImageFileOfRef(path)
  return file === undefined ? undefined : shownImageFilePath(sessionId, file)
}

/** 删一条会话的全部快照（删会话时）。从不抛：清理失败不该让删除半途而废，与 tool_results 的清理同一个口径 */
export function removeShownImages(sessionId: string): void {
  try {
    if (!isSafeSessionId(sessionId)) return
    const dir = getShownImagesDir(sessionId)
    if (!existsSync(dir)) return
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    log.warn(`删会话 ${sessionId} 的快照失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 分支：把源会话的快照整个拷给新会话（文件名不变，历史照常显示）。没有就什么都不做 */
export function copyShownImages(fromSessionId: string, toSessionId: string): void {
  if (!isSafeSessionId(fromSessionId) || !isSafeSessionId(toSessionId)) return
  const from = getShownImagesDir(fromSessionId)
  if (!existsSync(from)) return
  cpSync(from, getShownImagesDir(toSessionId), { recursive: true })
}
