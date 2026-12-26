/**
 * `RegistryFsPort` —— 注册表与技能核心（Agent / Policy / Hook / Bot / Skill）共享的最小同步文件端口。
 *
 * - 桌面宿主实现：薄包一层 Node `fs` + `path`（含 `writeFileAtomic`、`realpathSync` 与 `statSync` 指纹）；
 * - iOS 宿主实现：基于 `createMemoryRegistryFs` 的同步内存快照 + 写穿队列（`iosNativeFs` 异步落盘 + `flush()`）。
 *
 * 保持同步契约使所有注册表的同步读口（`getProfile` / `getUserPolicies` / `listForEngine` / `findEnabled`）
 * 在桌面与 iOS 之间零分叉、完全共用同一套业务实现。
 */

export interface RegistryFsPort {
  /** 文件或目录是否存在 */
  exists(path: string): boolean
  /** 是否存在且为普通文件 */
  isFile(path: string): boolean
  /** 列出目录下直接子文件的文件名（非目录，不含路径前缀，升序） */
  listFiles(dir: string): string[]
  /** 列出目录下直接子目录的目录名（不含路径前缀，升序） */
  listDirs(dir: string): string[]
  /** 读取 UTF-8 文本；文件不存在返回 null，读取异常可抛出 */
  readText(path: string): string | null
  /** 写入 UTF-8 文本（自动确保父目录存在；atomic 为 true 时桌面走临时文件+rename） */
  writeText(path: string, content: string, opts?: { atomic?: boolean }): void
  /** 删除文件 */
  deleteFile(path: string): void
  /** 移动/重命名文件（自动确保目标父目录存在） */
  moveFile(src: string, dest: string): void
  /** 递归删除目录 */
  rmDir(path: string): void
  /** 路径拼接 */
  join(...parts: string[]): string
  /** 取路径末段 */
  basename(p: string): string
  /** 取父目录 */
  dirname(p: string): string
  /** 归一化路径 */
  resolve(p: string): string
  /** 路径分隔符（默认 `/`） */
  readonly sep: string
  /** 两个路径是否指向同一真实目录（桌面比对 realpath；缺省按 resolve 比较） */
  samePath?(a: string, b: string): boolean
  /** 真实路径（桌面用 realpathSync.native 校验符号链接 + `..`；缺省同 resolve） */
  realPath?(p: string): string
  /** 可选：文件修改时间（毫秒时间戳；用于跟踪项清单、产物列表排序） */
  mtimeMs?(path: string): number
  /**
   * 目录内容指纹（桌面用于 policy/hook 缓存核对外部编辑器改动）；
   * 返回 null 或未实现表示不做跨进程 stat 缓存（纯内存/应用内写路径驱动）。
   */
  fingerprint?(dir: string, names: readonly string[], opts?: { includeCtime?: boolean }): string
}

/** 轻量 POSIX 路径归一化（无 Node 依赖，供 iOS / 内存端口 / 测试共用） */
export function normalizePosixPath(raw: string): string {
  const isAbs = raw.startsWith('/')
  const parts = raw.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  const stack: string[] = []
  for (const seg of parts) {
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!isAbs) {
        stack.push('..')
      }
    } else {
      stack.push(seg)
    }
  }
  const joined = stack.join('/')
  if (isAbs) return '/' + joined
  return joined || '.'
}

export function posixJoin(...parts: string[]): string {
  const nonEmpty = parts.filter((p) => p.length > 0)
  if (nonEmpty.length === 0) return ''
  return normalizePosixPath(nonEmpty.join('/'))
}

export function posixBasename(p: string): string {
  const cleaned = p.replace(/\/+$/, '')
  const idx = cleaned.lastIndexOf('/')
  return idx === -1 ? cleaned : cleaned.slice(idx + 1)
}

export function posixDirname(p: string): string {
  const cleaned = p.replace(/\/+$/, '')
  const idx = cleaned.lastIndexOf('/')
  if (idx === -1) return '.'
  if (idx === 0) return '/'
  return cleaned.slice(0, idx)
}

export interface MemoryRegistryFsHooks {
  onWrite?: (path: string, content: string) => void
  onDelete?: (path: string) => void
  onMove?: (src: string, dest: string) => void
  onRmDir?: (dir: string) => void
}

export interface MemoryRegistryFs extends RegistryFsPort {
  /** 直接读写底层文件快照（供宿主初始化装载或外部目录刷新） */
  readonly files: Map<string, string>
  /** 用新快照替换某个目录前缀下的所有文件（不触发写穿钩子） */
  replaceSubtree(dirPrefix: string, entries: ReadonlyMap<string, string>): void
}

function normKey(p: string): string {
  const n = normalizePosixPath(p)
  return n === '.' ? '' : n.replace(/\/+$/, '')
}

/**
 * 同步内存 `RegistryFsPort`（带可选写穿钩子）：
 * 既用于纯单测，也是 iOS `IosCachedRegistryFs` 的同步快照底座。
 */
export function createMemoryRegistryFs(
  initialFiles?: Record<string, string>,
  hooks?: MemoryRegistryFsHooks
): MemoryRegistryFs {
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  const now = Date.now()
  if (initialFiles) {
    for (const [k, v] of Object.entries(initialFiles)) {
      const nk = normKey(k)
      files.set(nk, v)
      mtimes.set(nk, now)
    }
  }

  const hasPrefixDir = (dirKey: string): boolean => {
    const prefix = dirKey ? `${dirKey}/` : ''
    for (const key of files.keys()) {
      if (!prefix || key.startsWith(prefix)) return true
    }
    return false
  }

  return {
    files,
    sep: '/',
    join: posixJoin,
    basename: posixBasename,
    dirname: posixDirname,
    resolve: normalizePosixPath,

    exists(path: string): boolean {
      const k = normKey(path)
      return files.has(k) || hasPrefixDir(k)
    },

    isFile(path: string): boolean {
      return files.has(normKey(path))
    },

    listFiles(dir: string): string[] {
      const d = normKey(dir)
      const prefix = d ? `${d}/` : ''
      const out: string[] = []
      for (const key of files.keys()) {
        if (prefix && !key.startsWith(prefix)) continue
        const rest = prefix ? key.slice(prefix.length) : key
        if (!rest || rest.includes('/')) continue
        out.push(rest)
      }
      return out.sort()
    },

    listDirs(dir: string): string[] {
      const d = normKey(dir)
      const prefix = d ? `${d}/` : ''
      const dirs = new Set<string>()
      for (const key of files.keys()) {
        if (prefix && !key.startsWith(prefix)) continue
        const rest = prefix ? key.slice(prefix.length) : key
        const slash = rest.indexOf('/')
        if (slash > 0) dirs.add(rest.slice(0, slash))
      }
      return [...dirs].sort()
    },

    readText(path: string): string | null {
      const k = normKey(path)
      return files.has(k) ? files.get(k)! : null
    },

    writeText(path: string, content: string): void {
      const k = normKey(path)
      files.set(k, content)
      mtimes.set(k, Date.now())
      hooks?.onWrite?.(k, content)
    },

    deleteFile(path: string): void {
      const k = normKey(path)
      if (!files.has(k)) throw new Error(`File not found: ${path}`)
      files.delete(k)
      mtimes.delete(k)
      hooks?.onDelete?.(k)
    },

    moveFile(src: string, dest: string): void {
      const sk = normKey(src)
      const dk = normKey(dest)
      const content = files.get(sk)
      if (content === undefined) throw new Error(`File not found: ${src}`)
      const prevMtime = mtimes.get(sk) ?? Date.now()
      files.delete(sk)
      mtimes.delete(sk)
      files.set(dk, content)
      mtimes.set(dk, prevMtime)
      if (hooks?.onMove) {
        hooks.onMove(sk, dk)
      } else {
        hooks?.onWrite?.(dk, content)
        hooks?.onDelete?.(sk)
      }
    },

    rmDir(path: string): void {
      const d = normKey(path)
      const prefix = d ? `${d}/` : ''
      const removed: string[] = []
      for (const key of [...files.keys()]) {
        if (key === d || (prefix && key.startsWith(prefix))) {
          files.delete(key)
          mtimes.delete(key)
          removed.push(key)
        }
      }
      if (hooks?.onRmDir) {
        hooks.onRmDir(d)
      } else {
        for (const k of removed) hooks?.onDelete?.(k)
      }
    },

    mtimeMs(path: string): number {
      return mtimes.get(normKey(path)) ?? 0
    },

    replaceSubtree(dirPrefix: string, entries: ReadonlyMap<string, string>): void {
      const d = normKey(dirPrefix)
      const prefix = d ? `${d}/` : ''
      for (const key of [...files.keys()]) {
        if (prefix ? key.startsWith(prefix) : true) {
          files.delete(key)
          mtimes.delete(key)
        }
      }
      const stamp = Date.now()
      for (const [rel, content] of entries) {
        const full = d ? posixJoin(d, rel) : normKey(rel)
        const nk = normKey(full)
        files.set(nk, content)
        mtimes.set(nk, stamp)
      }
    }
  }
}
