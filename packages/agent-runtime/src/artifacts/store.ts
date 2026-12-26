/**
 * 会话 Artifacts 共享存储核心（桌面与 iOS 单一真源）。
 *
 * 负责标题提取（`titleOf`）、HTML 独立打开 CSP 注入（`withStandaloneCsp`）、扩展名白名单、
 * slug 去重命名、列举/按名与按标题查找/读写/复制（fork 级联）/删除（会话删除级联）。
 */
import { SANDBOX_CSP } from '@shuvix/chat-protocol/utils/interactiveFence'
import { slugify } from '../knowledge/bundlePaths'
import type { RegistryFsPort } from '../registries/fsPort'

/** 一件 artifact 的元信息（标题现算，不落盘） */
export interface ArtifactInfo {
  /** 文件名（含扩展名）—— 模型按它寻址 */
  name: string
  /** 人读标题：从内容里取，取不到回落文件名主干 */
  title: string
  /** 路径 —— 桌面为绝对路径，iOS 为沙箱相对路径 */
  path: string
}

/** 允许的扩展名白名单 */
export const ALLOWED_ARTIFACT_EXT: ReadonlySet<string> = new Set([
  'svg',
  'md',
  'txt',
  'csv',
  'json',
  'html'
])

/** 独立打开时生效的 CSP 头（与沙箱 SANDBOX_CSP 同一条） */
const STANDALONE_CSP_LINE = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`

/** html artifact 落盘前加上 STANDALONE_CSP_LINE（幂等） */
export function withStandaloneCsp(content: string): string {
  return content.startsWith(STANDALONE_CSP_LINE) ? content : `${STANDALONE_CSP_LINE}\n${content}`
}

/** 标题提取 —— 优先 HTML `<title>`，次之 SVG `aria-label` / 根 `<title>`，再其次 Markdown `#`，最后文件名主干 */
export function titleOf(content: string, name: string): string {
  const htmlTitle = /^\s*(?:<meta\b[^>]*>\s*)?<title[^>]*>([^<]+)<\/title>/i.exec(content)
  if (htmlTitle?.[1].trim()) return htmlTitle[1].trim()
  const aria = /<svg\b[^>]*\saria-label\s*=\s*"([^"]+)"/i.exec(content)
  if (aria?.[1].trim()) return aria[1].trim()
  const rootTitle = /<svg\b[^>]*>\s*<title[^>]*>([^<]+)<\/title>/i.exec(content)
  if (rootTitle?.[1].trim()) return rootTitle[1].trim()
  const heading = /^#\s+(.+)$/m.exec(content)
  if (heading) return heading[1].trim()
  return name.replace(/\.[^.]+$/, '')
}

function dedupe(stem: string, ext: string, taken: (n: string) => boolean): string {
  if (!taken(`${stem}.${ext}`)) return `${stem}.${ext}`
  for (let i = 2; i < 1000; i++) {
    if (!taken(`${stem}-${i}.${ext}`)) return `${stem}-${i}.${ext}`
  }
  return `${stem}-${Date.now()}.${ext}`
}

/** 安全的 sessionId 判定（不含路径分隔、`..` 或空串） */
export function isSafeArtifactSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    !sessionId.startsWith('.') &&
    !/[/\\]/.test(sessionId) &&
    !sessionId.includes('..')
  )
}

export interface ArtifactStoreCoreDeps {
  fs: RegistryFsPort
  /** 返回某会话的 artifacts 目录路径 */
  getSessionDir: (sessionId: string) => string
  /** 可选自定义 sessionId 安全判定（桌面传 `isSafeSessionId`） */
  isSafeSessionId?: (sessionId: string) => boolean
  /** 可选整目录复制实现（桌面用 `cpSync` 保留 `.git` 历史；省略则逐文件复制） */
  copyDir?: (fromDir: string, toDir: string) => void
  /** 可选写后观察者（桌面登记进文件库） */
  onWritten?: (sessionId: string, artifact: ArtifactInfo) => void
}

export class ArtifactStoreCore {
  private writeObserver: ((sessionId: string, artifact: ArtifactInfo) => void) | null = null

  constructor(private readonly deps: ArtifactStoreCoreDeps) {
    if (deps.onWritten) this.writeObserver = deps.onWritten
  }

  setWriteObserver(observer: ((sessionId: string, artifact: ArtifactInfo) => void) | null): void {
    this.writeObserver = observer
  }

  private isSafeId(sessionId: string): boolean {
    return this.deps.isSafeSessionId
      ? this.deps.isSafeSessionId(sessionId)
      : isSafeArtifactSessionId(sessionId)
  }

  listArtifacts(sessionId: string): ArtifactInfo[] {
    if (!this.isSafeId(sessionId)) return []
    const dir = this.deps.getSessionDir(sessionId)
    if (!this.deps.fs.exists(dir)) return []
    return this.deps.fs
      .listFiles(dir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => {
        const path = this.deps.fs.join(dir, name)
        let content = ''
        try {
          content = this.deps.fs.readText(path) ?? ''
        } catch {
          /* 读不到就只用文件名兜标题 */
        }
        return { name, title: titleOf(content, name), path }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  findArtifact(sessionId: string, name: string): ArtifactInfo | null {
    const wanted = name.trim()
    if (!wanted || !this.isSafeId(sessionId)) return null
    const dir = this.deps.getSessionDir(sessionId)
    if (!this.deps.fs.exists(dir)) return null

    const files = this.deps.fs.listFiles(dir).filter((f) => !f.startsWith('.'))
    const byName = files.find((f) => f.toLowerCase() === wanted.toLowerCase())
    if (byName) {
      const path = this.deps.fs.join(dir, byName)
      let content = ''
      try {
        content = this.deps.fs.readText(path) ?? ''
      } catch {
        /* 读不到就只用文件名兜标题 */
      }
      return { name: byName, title: titleOf(content, byName), path }
    }

    const byTitle = this.listArtifacts(sessionId).filter(
      (a) => a.title.toLowerCase() === wanted.toLowerCase()
    )
    return byTitle.length === 1 ? byTitle[0] : null
  }

  readArtifact(sessionId: string, name: string): string | null {
    if (!this.isSafeId(sessionId)) return null
    const found = this.findArtifact(sessionId, name)
    if (!found) return null
    try {
      return this.deps.fs.readText(found.path)
    } catch {
      return null
    }
  }

  writeArtifact(params: {
    sessionId: string
    title: string
    ext: string
    content: string
  }): ArtifactInfo {
    if (!this.isSafeId(params.sessionId)) {
      throw new Error(`Invalid session id: ${params.sessionId}`)
    }
    const ext = params.ext.replace(/^\./, '').toLowerCase()
    if (!ALLOWED_ARTIFACT_EXT.has(ext)) {
      throw new Error(
        `Unsupported artifact type ".${ext}" (allowed: ${[...ALLOWED_ARTIFACT_EXT].join(', ')})`
      )
    }
    const dir = this.deps.getSessionDir(params.sessionId)
    const taken = new Set(this.deps.fs.exists(dir) ? this.deps.fs.listFiles(dir) : [])
    const name = dedupe(slugify(params.title, 'artifact'), ext, (n) => taken.has(n))
    const path = this.deps.fs.join(dir, name)
    const content = ext === 'html' ? withStandaloneCsp(params.content) : params.content
    this.deps.fs.writeText(path, content)
    const made = { name, title: titleOf(content, name), path }
    try {
      this.writeObserver?.(params.sessionId, made)
    } catch {
      /* 观察者是增益：失败不影响已经写下的产物 */
    }
    return made
  }

  copySessionArtifacts(fromSessionId: string, toSessionId: string): void {
    if (!this.isSafeId(fromSessionId) || !this.isSafeId(toSessionId)) return
    const from = this.deps.getSessionDir(fromSessionId)
    if (!this.deps.fs.exists(from)) return
    const to = this.deps.getSessionDir(toSessionId)
    if (this.deps.copyDir) {
      this.deps.copyDir(from, to)
      return
    }
    for (const fileName of this.deps.fs.listFiles(from)) {
      if (fileName.startsWith('.')) continue
      const text = this.deps.fs.readText(this.deps.fs.join(from, fileName))
      if (text !== null) {
        this.deps.fs.writeText(this.deps.fs.join(to, fileName), text)
      }
    }
  }

  deleteSessionArtifacts(sessionId: string): void {
    if (!this.isSafeId(sessionId)) return
    const dir = this.deps.getSessionDir(sessionId)
    if (!this.deps.fs.exists(dir)) return
    try {
      this.deps.fs.rmDir(dir)
    } catch {
      /* 删不掉只是留下几个文本文件，不值得让删会话失败 */
    }
  }
}
