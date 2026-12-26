/**
 * 知识库路径算术（宿主无关，唯一一份）—— 两个根 + 内置库根以工厂参数注入，bundle id 命名空间两端一致：
 * 项目库 `projects/<id>`、bot 库 `bots/<key>`、用户库 `knowledge/<库名>`、内置库 `builtin/<库名>`。
 *
 * 纯字符串运算 + 注入的 `dirExists`（内置库按界面语言选子目录）与 `join`（桌面 `node:path.join`、iOS `path.posix.join`），
 * 不直接 import 任何 fs / path 模块。
 */
import {
  KNOWLEDGE_BOTS_DIR,
  KNOWLEDGE_BUILTIN_DIR,
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_PROJECTS_DIR,
  KNOWLEDGE_USER_PROJECT_ID,
  KNOWLEDGE_USER_ROOT_DIR
} from '@shuvix/chat-protocol/knowledge'
import { escapesBundle, normalizeBundlePath } from '../bundlePaths'
import { titleFromPath } from '../conceptFile'

export const PROJECTS_CONTAINER = KNOWLEDGE_PROJECTS_DIR
export const USER_CONTAINER = KNOWLEDGE_USER_ROOT_DIR
export const BOTS_CONTAINER = KNOWLEDGE_BOTS_DIR
export const BUILTIN_CONTAINER = KNOWLEDGE_BUILTIN_DIR

export const botBundleId = (key: string): string => `${BOTS_CONTAINER}/${key}`
export const projectBundleId = (projectId: string): string => `${PROJECTS_CONTAINER}/${projectId}`
export const userBundleId = (name: string): string => `${USER_CONTAINER}/${name}`
export const builtinBundleId = (name: string): string => `${BUILTIN_CONTAINER}/${name}`

export const isBotBundle = (id: string): boolean =>
  normalizeBundlePath(id).split('/')[0] === BOTS_CONTAINER
export const isUserBundle = (id: string): boolean =>
  normalizeBundlePath(id).split('/')[0] === USER_CONTAINER
export const isBuiltinBundle = (id: string): boolean =>
  normalizeBundlePath(id).split('/')[0] === BUILTIN_CONTAINER

/** 能当用户库名的目录名：非空、单段、不以点开头、不是 `..` */
export function isValidLibraryName(name: string): boolean {
  return !!name && !/[/\\]/.test(name) && !name.startsWith('.') && name !== '..'
}

export interface KnowledgePathsOptions {
  getUserRoot: () => string
  getShuvixRoot: () => string
  getBuiltinRoot: () => string
  join: (...parts: string[]) => string
  dirExists: (path: string) => boolean
  language: () => string
  builtinDisplayName: () => string
}

const BUILTIN_FALLBACK_LANGUAGE = 'en'

const hasHiddenSegment = (segs: readonly string[]): boolean => segs.some((s) => s.startsWith('.'))

export function createKnowledgePaths(opts: KnowledgePathsOptions): {
  join: (...parts: string[]) => string
  getShuvixKnowledgeRoot: () => string
  getUserKnowledgeRoot: () => string
  getBuiltinKnowledgeRoot: () => string
  builtinBaseDisplayName: () => string
  builtinLanguageDir: (name: string) => string
  bundleDir: (bundle: string) => string
  bundleFilePath: (bundle: string, rel: string) => string
  entryFilePath: (id: string) => string
  toShuvixRelative: (absPath: string) => string | null
  toUserRelative: (absPath: string) => string | null
  toBuiltinRelative: (absPath: string) => string | null
  locateBundle(absPath: string): { bundle: string; rel: string } | null
} {
  function builtinLanguageDir(name: string): string {
    const lang = (opts.language() || BUILTIN_FALLBACK_LANGUAGE).split('-')[0].toLowerCase()
    return opts.dirExists(opts.join(opts.getBuiltinRoot(), name, lang))
      ? lang
      : BUILTIN_FALLBACK_LANGUAGE
  }

  function resolveId(id: string): string {
    const segs = normalizeBundlePath(id).split('/')
    if (segs[0] === USER_CONTAINER) return opts.join(opts.getUserRoot(), ...segs.slice(1))
    if (segs[0] === BUILTIN_CONTAINER) {
      const [, name = '', ...rest] = segs
      return opts.join(opts.getBuiltinRoot(), name, name ? builtinLanguageDir(name) : '', ...rest)
    }
    return opts.join(opts.getShuvixRoot(), ...segs)
  }

  function relativeTo(root: string, absPath: string): string | null {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
    const p = absPath.replace(/\\/g, '/')
    if (!r || !p.startsWith(`${r}/`)) return null
    return p.slice(r.length + 1)
  }

  return {
    join: opts.join,
    getShuvixKnowledgeRoot: () => opts.getShuvixRoot(),
    getUserKnowledgeRoot: () => opts.getUserRoot(),
    getBuiltinKnowledgeRoot: () => opts.getBuiltinRoot(),
    builtinBaseDisplayName: () => opts.builtinDisplayName(),
    builtinLanguageDir,
    bundleDir: (bundle: string): string => resolveId(bundle),
    bundleFilePath: (bundle: string, rel: string): string =>
      opts.join(resolveId(bundle), ...normalizeBundlePath(rel).split('/')),
    entryFilePath: (id: string): string => resolveId(id),
    toShuvixRelative: (absPath: string): string | null => relativeTo(opts.getShuvixRoot(), absPath),
    toUserRelative: (absPath: string): string | null => relativeTo(opts.getUserRoot(), absPath),
    toBuiltinRelative: (absPath: string): string | null =>
      relativeTo(opts.getBuiltinRoot(), absPath),
    locateBundle(absPath: string): { bundle: string; rel: string } | null {
      const shuvixRel = relativeTo(opts.getShuvixRoot(), absPath)
      if (shuvixRel !== null) {
        const segs = normalizeBundlePath(shuvixRel).split('/')
        if (
          segs.length < 3 ||
          (segs[0] !== PROJECTS_CONTAINER && segs[0] !== BOTS_CONTAINER) ||
          hasHiddenSegment(segs.slice(1))
        ) {
          return null
        }
        return { bundle: `${segs[0]}/${segs[1]}`, rel: segs.slice(2).join('/') }
      }
      const userRel = relativeTo(opts.getUserRoot(), absPath)
      if (userRel !== null) {
        const segs = normalizeBundlePath(userRel).split('/')
        if (segs.length < 2 || !isValidLibraryName(segs[0]) || hasHiddenSegment(segs)) return null
        return { bundle: userBundleId(segs[0]), rel: segs.slice(1).join('/') }
      }
      const builtinRel = relativeTo(opts.getBuiltinRoot(), absPath)
      if (builtinRel !== null) {
        const segs = normalizeBundlePath(builtinRel).split('/')
        if (
          segs.length < 3 ||
          !isValidLibraryName(segs[0]) ||
          hasHiddenSegment(segs) ||
          segs[1] !== builtinLanguageDir(segs[0])
        ) {
          return null
        }
        return { bundle: builtinBundleId(segs[0]), rel: segs.slice(2).join('/') }
      }
      return null
    }
  }
}

export type KnowledgePaths = ReturnType<typeof createKnowledgePaths>

export type KnowledgeCarrierProjectId =
  | typeof KNOWLEDGE_PROJECT_ID
  | typeof KNOWLEDGE_USER_PROJECT_ID
  | typeof KNOWLEDGE_BUILTIN_PROJECT_ID

export interface ResolvedKnowledgeNoteTarget {
  readonly bundle: string
  readonly rel: string
  readonly entryId: string
  readonly carrierProjectId: KnowledgeCarrierProjectId
  readonly notebookPath: string
  readonly title: string
  readonly readonly: boolean
}

/**
 * 解析知识库笔记条目路径 → 规范承载项目 ID 与 `notebookPath`（桌面与 iOS 单一真源）。
 * 越界、指到容器或库目录本身时抛错。
 */
export function resolveKnowledgeNoteTarget(
  paths: Pick<KnowledgePaths, 'entryFilePath' | 'locateBundle'>,
  relPath: string,
  title?: string
): ResolvedKnowledgeNoteTarget {
  const normalized = normalizeBundlePath(relPath)
  const located = normalized ? paths.locateBundle(paths.entryFilePath(normalized)) : null
  if (!located) throw new Error(`Invalid knowledge path: ${relPath}`)
  const entryId = `${located.bundle}/${located.rel}`
  const builtin = isBuiltinBundle(located.bundle)
  const user = isUserBundle(located.bundle)
  const carrierProjectId: KnowledgeCarrierProjectId = builtin
    ? KNOWLEDGE_BUILTIN_PROJECT_ID
    : user
      ? KNOWLEDGE_USER_PROJECT_ID
      : KNOWLEDGE_PROJECT_ID
  const notebookPath = builtin
    ? located.rel
    : user
      ? entryId.slice(USER_CONTAINER.length + 1)
      : entryId
  return {
    bundle: located.bundle,
    rel: located.rel,
    entryId,
    carrierProjectId,
    notebookPath,
    title: title?.trim() || titleFromPath(normalized),
    readonly: builtin
  }
}

/**
 * 校验并解析知识库笔记本会话的绝对文件路径（`files.read` / `files.write` fail-closed 守卫）。
 * `requestedPath` 必须与会话自身的 `notebookPath` 精确匹配，且落回对应的合法 bundle 根内。
 */
export function resolveKnowledgeNoteAbsPath(
  paths: Pick<KnowledgePaths, 'entryFilePath' | 'locateBundle'>,
  carrierProjectId: string | null | undefined,
  notebookPath: string | null | undefined,
  requestedPath: string,
  builtinBundleName = 'shuvix'
): {
  readonly absPath: string
  readonly bundle: string
  readonly rel: string
  readonly readonly: boolean
} | null {
  if (!notebookPath || requestedPath !== notebookPath) return null
  const normalized = normalizeBundlePath(notebookPath)
  if (!normalized || normalized !== notebookPath || escapesBundle(notebookPath)) return null
  if (carrierProjectId === KNOWLEDGE_BUILTIN_PROJECT_ID) {
    const absPath = paths.entryFilePath(`${BUILTIN_CONTAINER}/${builtinBundleName}/${normalized}`)
    const located = paths.locateBundle(absPath)
    if (!located || !isBuiltinBundle(located.bundle) || located.rel !== notebookPath) return null
    return { absPath, bundle: located.bundle, rel: located.rel, readonly: true }
  }
  if (carrierProjectId === KNOWLEDGE_USER_PROJECT_ID) {
    const absPath = paths.entryFilePath(`${USER_CONTAINER}/${normalized}`)
    const located = paths.locateBundle(absPath)
    const canonical = located
      ? `${located.bundle}/${located.rel}`.slice(USER_CONTAINER.length + 1)
      : ''
    if (!located || !isUserBundle(located.bundle) || canonical !== notebookPath) return null
    return { absPath, bundle: located.bundle, rel: located.rel, readonly: false }
  }
  if (carrierProjectId === KNOWLEDGE_PROJECT_ID) {
    const absPath = paths.entryFilePath(normalized)
    const located = paths.locateBundle(absPath)
    const canonical = located ? `${located.bundle}/${located.rel}` : ''
    if (
      !located ||
      isUserBundle(located.bundle) ||
      isBuiltinBundle(located.bundle) ||
      canonical !== notebookPath
    ) {
      return null
    }
    return { absPath, bundle: located.bundle, rel: located.rel, readonly: false }
  }
  return null
}

/** 纯 POSIX 路径拼接（无 node:path 依赖，iOS WebView 可用） */
export function posixJoin(...parts: string[]): string {
  const joined = parts.filter((p) => p !== '').join('/')
  const norm = joined.replace(/\/+/g, '/')
  const abs = norm.startsWith('/') ? '/' : ''
  const segs: string[] = []
  for (const seg of norm.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..' && segs.length > 0 && segs[segs.length - 1] !== '..') segs.pop()
    else if (seg !== '..' || !abs) segs.push(seg)
  }
  const out = abs + segs.join('/')
  return out || (abs ? '/' : '.')
}
