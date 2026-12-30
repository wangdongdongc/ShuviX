/**
 * 看图层（chat-ui ImageViewer）在桌面上的「复制」与「下载」：页面拿不到 `shuvix-preview://` 的字节（跨源，fetch 被拒），
 * 所以交给主进程 —— 复制进系统剪贴板，下载弹系统的另存为对话框。路径与引用的解析与打开文件同一份（resolveOpenTarget）。
 * web 客户端的图走同源 HTTP 路由，页面自己 fetch，不用这里。
 */
import {
  BrowserWindow,
  ClipboardItem,
  app,
  clipboard,
  dialog,
  nativeImage,
  type WebContents
} from 'electron'
import { copyFile, readFile, rm } from 'fs/promises'
import { createWriteStream, existsSync } from 'fs'
import { basename, join } from 'path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ExecClient } from '@shuvix/exec-client'
import { resolveOpenTarget } from './previewWindowService'
import { resolvePreviewTarget, type PreviewFileTarget } from './fileServing'
import { createLogger } from '../logger'

const log = createLogger('ImageFileActions')

export interface ImageFileParams {
  sessionId: string
  /** 绝对路径，或 `library:` / `shown:` 引用，或相对该会话工作目录的路径 */
  path: string
  /** 另存为的默认文件名（快照、库里的文件名可能是哈希） */
  name?: string
}

type ExecTarget = Extract<PreviewFileTarget, { kind: 'exec' }>

/** 只在目标属于执行面时返回 exec target；local 仍走既有 resolveOpenTarget 本地分支 */
function execTargetOf(sessionId: string, path: string): ExecTarget | null {
  try {
    const target = resolvePreviewTarget(sessionId, path)
    return target.kind === 'exec' ? target : null
  } catch {
    return null
  }
}

/** 经 execClient.readStream 读入内存（仅用于剪贴板复制，带字节上限） */
async function readExecBuffer(client: ExecClient, path: string, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of client.readStream(path, { maxBytes: maxBytes + 1 })) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`Image exceeds ${maxBytes} bytes`)
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.concat(chunks)
}

/** 把图复制进系统剪贴板；读不了、不是系统能解的图 → false */
export async function copyImageFile(params: ImageFileParams): Promise<boolean> {
  const execTarget = execTargetOf(params.sessionId, params.path)
  if (execTarget) {
    try {
      const client = await execTarget.getClient()
      const bytes = await readExecBuffer(client, execTarget.absolutePath, 32 * 1024 * 1024)
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return false
      const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' })
      await clipboard.write([new ClipboardItem({ 'image/png': png })])
      return true
    } catch (err) {
      log.warn(`复制远端图片失败 ${execTarget.absolutePath}: ${(err as Error).message}`)
      return false
    }
  }
  const target = resolveOpenTarget(params)
  if (!target) return false
  try {
    const image = nativeImage.createFromBuffer(await readFile(target.absolute))
    if (image.isEmpty()) {
      log.info(`复制图片：系统解不了这张图 ${target.absolute}`)
      return false
    }
    const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' })
    await clipboard.write([new ClipboardItem({ 'image/png': png })])
    return true
  } catch (err) {
    log.warn(`复制图片失败 ${target.absolute}: ${(err as Error).message}`)
    return false
  }
}

/** 文件名里不该有的字符换掉；空了就用原文件名 */
export function saveNameOf(name: string | undefined, fallback: string): string {
  const safe = Array.from(name ?? '')
    .map((ch) => (ch.charCodeAt(0) < 0x20 || '\\/:*?"<>|'.includes(ch) ? '_' : ch))
    .join('')
  const cleaned = basename(safe).trim()
  // 全是点（`..`）会让默认位置跑到下载目录的上一级
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : fallback
}

/** 弹另存为对话框把图存出去 */
export async function saveImageFile(
  params: ImageFileParams,
  sender?: WebContents
): Promise<'saved' | 'cancelled' | 'failed'> {
  const execTarget = execTargetOf(params.sessionId, params.path)
  if (execTarget) {
    let client: ExecClient
    try {
      client = await execTarget.getClient()
      const info = await client.stat(execTarget.absolutePath)
      if (!info.exists || !info.is_file) return 'failed'
    } catch {
      return 'failed'
    }
    const defaultPath = join(
      app.getPath('downloads'),
      saveNameOf(params.name, basename(execTarget.absolutePath))
    )
    const win = sender ? BrowserWindow.fromWebContents(sender) : null
    const result = win
      ? await dialog.showSaveDialog(win, { defaultPath })
      : await dialog.showSaveDialog({ defaultPath })
    if (result.canceled || !result.filePath) return 'cancelled'
    try {
      await pipeline(
        Readable.from(client.readStream(execTarget.absolutePath)),
        createWriteStream(result.filePath)
      )
      return 'saved'
    } catch (err) {
      await rm(result.filePath, { force: true }).catch(() => undefined)
      log.warn(`另存远端图片失败 ${execTarget.absolutePath}: ${(err as Error).message}`)
      return 'failed'
    }
  }
  const target = resolveOpenTarget(params)
  // 先确认还在，别等用户选好位置才说存不了（回收站里的库文件解出来是一个不存在的路径）
  if (!target || !existsSync(target.absolute)) return 'failed'
  const defaultPath = join(
    app.getPath('downloads'),
    saveNameOf(params.name, basename(target.absolute))
  )
  const win = sender ? BrowserWindow.fromWebContents(sender) : null
  const result = win
    ? await dialog.showSaveDialog(win, { defaultPath })
    : await dialog.showSaveDialog({ defaultPath })
  if (result.canceled || !result.filePath) return 'cancelled'
  try {
    await copyFile(target.absolute, result.filePath)
    return 'saved'
  } catch (err) {
    log.warn(`另存图片失败 ${target.absolute}: ${(err as Error).message}`)
    return 'failed'
  }
}
