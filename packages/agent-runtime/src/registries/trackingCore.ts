/**
 * `TrackingCore` —— 跟踪项业务核心（桌面与 iOS 单一真源）。
 *
 * 负责清单扫描（按修改时间倒序）、合法文件名校验、状态改写（保留 frontmatter 注释/键序，
 * 缺 frontmatter 时自动补全 `shuvix: track v1`）、删除前会话清理与可选 git 历史提交编排，
 * 以及操作串行队列（防止连点归档/撤销/删除互相踩踏）。
 */
import {
  TRACKING_MARKER_TYPE,
  TRACKING_MARKER_VERSION,
  isTrackingFileName,
  isTrackingStatus,
  trackingConclusion,
  trackingLatest,
  trackingStatusOf,
  trackingTitle,
  type TrackingItem,
  type TrackingStatus
} from '@shuvix/chat-protocol/trackingNotes'
import { upsertFrontmatterMappings } from '../shuvixMdWrite'
import type { RegistryFsPort } from './fsPort'

export interface TrackingCoreDeps {
  fs: RegistryFsPort
  getTrackingDir: () => string
  /** 删除某文件对应的打开中笔记本会话（返回删掉的 sessionId，没有为 null） */
  deleteNoteSession: (fileName: string) => Promise<string | null>
  /** 可选：宿主提交端口（桌面走 isomorphic-git 提交；返回 false 表示提交失败，阻止删除） */
  commitChanges?: (message: string) => Promise<boolean>
  /** 可选：写后异步持久化（iOS `flush()`） */
  flush?: () => Promise<void>
  /** 变更通知（`tracking.changed`） */
  onChanged?: () => void
}

export class TrackingCore {
  private chain: Promise<void> = Promise.resolve()

  constructor(private readonly deps: TrackingCoreDeps) {}

  /** 串行化跟踪项目录的写/提交/删操作 */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task)
    this.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /** 列出跟踪项目录中的全部跟踪项（按修改时间倒序） */
  listItems(): TrackingItem[] {
    const dir = this.deps.getTrackingDir()
    if (!this.deps.fs.exists(dir)) return []
    let names: string[]
    try {
      names = this.deps.fs.listFiles(dir)
    } catch {
      return []
    }
    const items: TrackingItem[] = []
    for (const fileName of names) {
      if (!isTrackingFileName(fileName)) continue
      const path = this.deps.fs.join(dir, fileName)
      try {
        if (!this.deps.fs.isFile(path)) continue
        const source = this.deps.fs.readText(path)
        if (source === null) continue
        items.push({
          fileName,
          title: trackingTitle(source, fileName),
          updatedAt: this.deps.fs.mtimeMs ? this.deps.fs.mtimeMs(path) : 0,
          path,
          status: trackingStatusOf(source),
          latest: trackingLatest(source),
          conclusion: trackingConclusion(source)
        })
      } catch {
        // 读不到的跳过
      }
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 校验待打开的跟踪项文件名是否存在且合法 */
  assertOpenableFile(fileName: string): string {
    if (!isTrackingFileName(fileName)) throw new Error(`Not a tracking file: ${fileName}`)
    const path = this.deps.fs.join(this.deps.getTrackingDir(), fileName)
    if (!this.deps.fs.isFile(path)) {
      throw new Error(`Tracking file not found: ${fileName}`)
    }
    return path
  }

  /**
   * 删掉一份跟踪项：先删笔记本会话，再删文件。若宿主提供 `commitChanges`，删前必须先提交成功
   * 才能删（否则抛错且保留文件），删后再提交一次。
   */
  async deleteItem(fileName: string): Promise<{ deleted: boolean; sessionId: string | null }> {
    if (!isTrackingFileName(fileName)) throw new Error(`Not a tracking file: ${fileName}`)
    const sessionId = await this.deps.deleteNoteSession(fileName)
    const path = this.deps.fs.join(this.deps.getTrackingDir(), fileName)
    if (!this.deps.fs.isFile(path)) {
      this.deps.onChanged?.()
      return { deleted: false, sessionId }
    }
    await this.exclusive(async () => {
      if (this.deps.commitChanges) {
        if (!(await this.deps.commitChanges(`Before deleting ${fileName}`))) {
          throw new Error(
            `Could not record ${fileName} in the tracked items history; it was not deleted`
          )
        }
      }
      this.deps.fs.deleteFile(path)
      await this.deps.flush?.()
      if (this.deps.commitChanges) {
        await this.deps.commitChanges(`Deleted ${fileName} (by the user)`)
      } else {
        this.deps.onChanged?.()
      }
    })
    return { deleted: true, sessionId }
  }

  /**
   * 改一项的状态：逐行改写 frontmatter `status`，无 frontmatter 时补全 `shuvix: track v1` + `status`。
   */
  async setStatus(fileName: string, status: TrackingStatus): Promise<{ changed: boolean }> {
    if (!isTrackingFileName(fileName)) throw new Error(`Not a tracking file: ${fileName}`)
    if (!isTrackingStatus(status)) throw new Error(`Not a tracking status: ${String(status)}`)
    const path = this.deps.fs.join(this.deps.getTrackingDir(), fileName)
    return this.exclusive(async () => {
      if (!this.deps.fs.isFile(path)) throw new Error(`Tracking file not found: ${fileName}`)
      const source = this.deps.fs.readText(path)
      if (source === null) throw new Error(`Tracking file not found: ${fileName}`)
      const next =
        upsertFrontmatterMappings(source, [['status', status]]) ??
        `---\nshuvix: ${TRACKING_MARKER_TYPE} v${TRACKING_MARKER_VERSION}\nstatus: ${status}\n---\n\n${source.replace(/^\uFEFF/, '')}`
      if (next === source) return { changed: false }
      this.deps.fs.writeText(path, next, { atomic: true })
      await this.deps.flush?.()
      if (this.deps.commitChanges) {
        await this.deps.commitChanges(`track: ${status} ${fileName}`)
      } else {
        this.deps.onChanged?.()
      }
      return { changed: true }
    })
  }
}
