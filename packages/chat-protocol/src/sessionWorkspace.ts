/**
 * 跨端统一会话工作目录与运行环境挂载契约（桌面 / iOS / 未来 Android 唯一真源，零 Node 依赖）。
 *
 * 核心不变量：
 *  1. 无论项目会话还是临时会话，持久化工作目录**恒定位于宿主机**（项目目录或宿主临时工作区）；
 *  2. 当会话绑定非宿主机运行环境（Unkernel / 未来 Docker / SSH 等）时，**必须**将当前会话的宿主机工作目录
 *     挂载进该运行环境的 `/workspace/<mountKey>`，绝不允许回落到运行环境内部盘（如 `/home/user`、
 *     `/data/workspace`）充当持久化工作目录；
 *  3. 宿主路径空间与 Guest 挂载路径空间之间的双向映射、临时工作区归属判定在所有端共用同一套纯函数规则。
 */

/** 非宿主机运行环境内挂载宿主工作目录的固定根路径 */
export const GUEST_WORKSPACE_ROOT = '/workspace' as const

export interface SessionWorkingDirectoryInput {
  readonly sessionId: string
  readonly projectPath?: string | null
  readonly settingsWorkingDirectory?: string | null
  /** 计算本会话专属宿主临时工作区路径（由各端提供本机原生临时区根） */
  readonly tempWorkspaceFor: (sessionId: string) => string
}

export interface WorkspaceMountInput {
  readonly hostWorkingDirectory: string
  readonly sessionId?: string | null
  readonly projectId?: string | null
  readonly tempWorkspaceBase?: string | null
}

export interface WorkspaceMountSpec {
  /** 合法的单段 POSIX 挂载键（仅 `[a-zA-Z0-9_-]+`） */
  readonly mountKey: string
  /** 规范化后的宿主机工作目录路径 */
  readonly hostPath: string
  /** Guest 运行环境内的挂载点路径（`/workspace/<mountKey>`） */
  readonly guestPath: string
}

export interface WorkspacePathMapper {
  /** 将落在已挂载宿主工作目录内的路径映射至 Guest 挂载路径，其余原样透传 */
  readonly toGuest: (hostPath: string) => string
  /** 将落在 Guest 挂载点内的路径映射回宿主机路径，其余原样透传 */
  readonly toHost: (guestPath: string) => string
}

/**
 * 判断一个 ID 是否能安全拼作临时工作区单段目录名（拒绝空串、路径分隔符与 `.`/`..`）。
 */
export function isSafeWorkspaceId(id: string): boolean {
  return !!id && !/[/\\]/.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}

function stripTrailingSeparators(p: string): string {
  const trimmed = p.trim()
  if (!trimmed) return ''
  // Preserve POSIX root `/` or Windows drive root `C:\` / `C:/`
  if (/^\/+$/.test(trimmed)) return '/'
  if (/^[a-zA-Z]:[/\\]+$/.test(trimmed)) return trimmed.slice(0, 3)
  return trimmed.replace(/[/\\]+$/, '')
}

function detectHostSeparator(base: string): '/' | '\\' {
  return base.includes('\\') && !base.includes('/') ? '\\' : '/'
}

function normalizeForCompare(p: string): { normalized: string; sep: '/' | '\\' } {
  const cleaned = stripTrailingSeparators(p)
  const isWin = /^[a-zA-Z]:/.test(cleaned) || cleaned.includes('\\')
  let normalized = cleaned.replace(/\\/g, '/')
  // Windows 盘符大小写不敏感，统一大写盘符用于前缀比对
  if (/^[a-z]:/.test(normalized)) {
    normalized = normalized[0].toUpperCase() + normalized.slice(1)
  }
  return { normalized, sep: isWin ? '\\' : '/' }
}

function ensureSlashSuffix(p: string): string {
  return p.endsWith('/') ? p : `${p}/`
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * 将项目 / 会话标识规范为合法的单段挂载键（`[a-zA-Z0-9_-]+`）。
 * 合法标识（如 UUID / `proj-1` / `sess-abc`）原样保留；含其它字符时附加稳定 FNV-1a 后缀避免碰撞。
 */
export function sanitizeWorkspaceMountKey(raw: string): string {
  const trimmed = raw.trim()
  if (/^[a-zA-Z0-9_-]{1,120}$/.test(trimmed)) return trimmed
  const safe = trimmed
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  const suffix = fnv1aHex(trimmed)
  return safe ? `${safe}-${suffix}` : `ws-${suffix}`
}

/**
 * 统一解析会话的宿主机工作目录：
 * 项目根目录 → 会话自带目录快照（`settings.workingDirectory`）→ 本会话宿主机临时工作区。
 */
export function resolveSessionWorkingDirectory(input: SessionWorkingDirectoryInput): string {
  const projectPath = input.projectPath?.trim()
  if (projectPath) return projectPath
  const ownDir = input.settingsWorkingDirectory?.trim()
  if (ownDir) return ownDir
  return input.tempWorkspaceFor(input.sessionId)
}

/**
 * 拼出指定会话在宿主机临时工作区根目录下的专属目录路径。
 */
export function tempWorkspacePathOf(tempBaseDir: string, sessionId: string): string {
  if (!isSafeWorkspaceId(sessionId)) {
    throw new Error(`Invalid sessionId for temp workspace: ${sessionId}`)
  }
  const base = stripTrailingSeparators(tempBaseDir)
  if (!base) {
    throw new Error('Temp workspace base directory cannot be empty')
  }
  const sep = detectHostSeparator(base)
  if (base.endsWith('/') || base.endsWith('\\')) {
    return `${base}${sessionId}`
  }
  return `${base}${sep}${sessionId}`
}

/**
 * 若 `dir` 正是 `tempBaseDir/<sessionId>`，返回其归属的 `sessionId`；否则返回 `undefined`。
 * 纯路径判定、不碰磁盘，供删除会话时判定共享临时目录（fork / 子会话）是否可安全清理。
 */
export function tempWorkspaceOwnerOf(
  dir: string | null | undefined,
  tempBaseDir: string | null | undefined
): string | undefined {
  if (!dir || !tempBaseDir) return undefined
  const normDir = normalizeForCompare(dir).normalized
  const normBase = normalizeForCompare(tempBaseDir).normalized
  if (!normDir || !normBase) return undefined
  const prefix = ensureSlashSuffix(normBase)
  if (!normDir.startsWith(prefix)) return undefined
  const rest = normDir.slice(prefix.length)
  if (!rest || rest.includes('/')) return undefined
  return isSafeWorkspaceId(rest) ? rest : undefined
}

/**
 * 为运行在非宿主机运行环境中的会话（或终端）计算强制挂载规格：
 *  - 关联项目（`projectId`）→ `/workspace/<projectId>`；
 *  - 宿主临时工作区（含 fork / 子会话共享同一 owner 目录）→ `/workspace/session-<ownerId>`；
 *  - 其它无项目宿主目录 → `/workspace/session-<sessionId>`（若无 sessionId 则按路径稳定哈希 `dir-<hash>`）。
 */
export function resolveWorkspaceMountSpec(input: WorkspaceMountInput): WorkspaceMountSpec {
  const hostPath = stripTrailingSeparators(input.hostWorkingDirectory)
  if (!hostPath) {
    throw new Error(
      'Cannot mount workspace into runtime environment: host working directory is empty'
    )
  }
  const projectId = input.projectId?.trim()
  let mountKey: string
  if (projectId) {
    mountKey = sanitizeWorkspaceMountKey(projectId)
  } else {
    const tempOwner = tempWorkspaceOwnerOf(hostPath, input.tempWorkspaceBase)
    if (tempOwner) {
      mountKey = `session-${sanitizeWorkspaceMountKey(tempOwner)}`
    } else if (input.sessionId?.trim()) {
      mountKey = `session-${sanitizeWorkspaceMountKey(input.sessionId)}`
    } else {
      mountKey = `dir-${fnv1aHex(normalizeForCompare(hostPath).normalized)}`
    }
  }
  return {
    mountKey,
    hostPath,
    guestPath: `${GUEST_WORKSPACE_ROOT}/${mountKey}`
  }
}

function normalizePosixLexical(p: string): string {
  const isAbs = p.startsWith('/')
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!isAbs) parts.push('..')
    } else {
      parts.push(seg)
    }
  }
  return (isAbs ? '/' : '') + parts.join('/')
}

/**
 * 构造宿主机工作目录 ↔ Guest 挂载目录的严格双向路径映射器（零 Node 依赖，兼容 POSIX 与 Windows 宿主）。
 */
export function createWorkspacePathMapper(
  mountedHostRoot?: string | null,
  mountedGuestRoot?: string | null
): WorkspacePathMapper {
  if (!mountedHostRoot?.trim() || !mountedGuestRoot?.trim()) {
    return {
      toGuest: (p) => p,
      toHost: (p) => p
    }
  }

  const { normalized: hostRootNorm, sep: hostSep } = normalizeForCompare(mountedHostRoot)
  const hostRootClean = stripTrailingSeparators(mountedHostRoot)
  const guestRootNorm = normalizePosixLexical(stripTrailingSeparators(mountedGuestRoot))
  const hostPrefix = ensureSlashSuffix(hostRootNorm)
  const guestPrefix = ensureSlashSuffix(guestRootNorm)

  const toGuest = (hostPath: string): string => {
    const rawHostNorm = normalizeForCompare(hostPath).normalized
    const isWinDrive = /^[A-Z]:/.test(rawHostNorm)
    const candidateNorm = isWinDrive
      ? rawHostNorm.slice(0, 2) + normalizePosixLexical(rawHostNorm.slice(2))
      : normalizePosixLexical(rawHostNorm)
    if (candidateNorm === hostRootNorm) return guestRootNorm
    if (!candidateNorm.startsWith(hostPrefix)) return hostPath
    const rel = candidateNorm.slice(hostPrefix.length)
    if (!rel) return guestRootNorm
    return guestRootNorm === '/' ? `/${rel}` : `${guestRootNorm}/${rel}`
  }

  const toHost = (guestPath: string): string => {
    const candidateNorm = normalizePosixLexical(guestPath.trim())
    if (candidateNorm === guestRootNorm) return hostRootClean
    if (!candidateNorm.startsWith(guestPrefix)) return guestPath
    const rel = candidateNorm.slice(guestPrefix.length)
    if (!rel) return hostRootClean
    const relHost = hostSep === '\\' ? rel.split('/').join('\\') : rel
    if (hostRootClean === '/') return `/${relHost}`
    if (hostRootClean.endsWith('\\') || hostRootClean.endsWith('/')) {
      return `${hostRootClean}${relHost}`
    }
    return `${hostRootClean}${hostSep}${relHost}`
  }

  return { toGuest, toHost }
}

/**
 * 强制校验运行环境驱动确实完成了宿主工作目录挂载（不允许静默回退到虚拟机内部目录）。
 */
export function assertMountedGuestWorkspace(
  mountedGuestPath: string | null | undefined,
  hostPath: string
): string {
  const trimmed = mountedGuestPath?.trim()
  if (!trimmed || !trimmed.startsWith('/')) {
    throw new Error(
      `Runtime environment failed to mount host working directory "${hostPath}". Refusing to fall back to internal guest storage.`
    )
  }
  return trimmed
}
