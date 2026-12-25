/**
 * 异步手动新建库 / 文件夹 / 条目（iOS 与 `KnowledgeCore` 用；IO 走 `FileSystemPort`）——
 * 业务规则全部来自 `./createOps` 纯函数，与桌面同步薄包装共用同一规则。
 */
import { normalizeBundlePath } from '../bundlePaths'
import type { FileSystemPort } from '../../fileTools/port'
import { isBuiltinBundle, isValidLibraryName, userBundleId, type KnowledgePaths } from './paths'
import {
  HUMAN_CREATE_ACTOR,
  buildManualEntryText,
  dedupeDirEntryName,
  knowledgeNameError,
  newBaseNameError,
  parseCreateDirId,
  pickNewEntryFileName,
  type KnowledgeCreateResult
} from './createOps'
import type { KnowledgeChangeOp } from './repoCommits'

export function createAsyncKnowledgeCreator(deps: {
  paths: KnowledgePaths
  fs: FileSystemPort
  listBundles: () => string[]
  projectExists: (id: string) => boolean
  botExists: (key: string) => boolean
  recordChange: (change: {
    bundle: string
    path: string
    op: KnowledgeChangeOp
    actor?: string
  }) => void
  announceDirChange: () => void
  t: (key: string, vars?: Record<string, unknown>) => string
}): {
  createBase: (rawName: string) => Promise<KnowledgeCreateResult>
  createFolder: (dirId: string, rawName: string) => Promise<KnowledgeCreateResult>
  createEntry: (dirId: string, rawTitle: string) => Promise<KnowledgeCreateResult>
  normalizePath: (path: string) => string
  isValidLibraryName: (name: string) => boolean
} {
  const { fs, paths } = deps

  /** FileSystemPort 无 mkdir：优先 port.mkdir，否则写一个隐藏占位文件再删掉（建出目录） */
  async function ensureDir(dir: string): Promise<void> {
    const portWithMkdir = fs as FileSystemPort & { mkdir?: (p: string) => Promise<void> }
    if (portWithMkdir.mkdir) {
      await portWithMkdir.mkdir(dir)
      return
    }
    const marker = paths.join(dir, '.shuvix-mkdir-tmp')
    await fs.writeFile(marker, '')
    if (fs.remove) await fs.remove(marker).catch(() => undefined)
  }

  async function namesIn(dir: string): Promise<string[]> {
    try {
      return (await fs.readdir(dir)).map((e) => e.name)
    } catch {
      return []
    }
  }

  async function subdirNames(dir: string): Promise<string[]> {
    try {
      return (await fs.readdir(dir)).filter((e) => e.isDirectory).map((e) => e.name)
    } catch {
      return []
    }
  }

  async function resolveTarget(
    dirId: string
  ): Promise<{ bundle: string; rel: string; abs: string } | null> {
    const parsed = parseCreateDirId(dirId, {
      isExistingBundle: (b) => deps.listBundles().includes(b),
      projectExists: deps.projectExists,
      botExists: deps.botExists
    })
    if (!parsed) return null
    let abs = paths.bundleDir(parsed.bundle)
    if (parsed.kind === 'root') return { bundle: parsed.bundle, rel: '', abs }
    const segs = parsed.segments
    for (const seg of segs) {
      if (!hasExactSubdirSync(await subdirNames(abs), seg)) return null
      abs = paths.join(abs, seg)
    }
    return { bundle: parsed.bundle, rel: parsed.rel, abs }
  }

  function hasExactSubdirSync(names: readonly string[], seg: string): boolean {
    const wanted = seg.normalize('NFC')
    return names.some((n) => n.normalize('NFC') === wanted)
  }

  async function createBase(rawName: string): Promise<KnowledgeCreateResult> {
    const name = rawName.trim()
    const bad = knowledgeNameError(name, deps.t) ?? newBaseNameError(name, deps.t)
    if (bad) return { success: false, error: bad }
    const root = paths.getUserKnowledgeRoot()
    try {
      await ensureDir(root)
    } catch {
      // 根可能已存在；mkdir 失败会在下面的目录创建中真实暴露
    }
    const names = await namesIn(root)
    if (!dedupeDirEntryName(names, name)) {
      return { success: false, error: deps.t('knowledge.errNameTaken', { name }) }
    }
    try {
      await ensureDir(paths.join(root, name))
    } catch (e) {
      return {
        success: false,
        error: deps.t('knowledge.errCreateFailed', { error: (e as Error).message })
      }
    }
    deps.announceDirChange()
    return { success: true, id: userBundleId(name) }
  }

  async function createFolder(dirId: string, rawName: string): Promise<KnowledgeCreateResult> {
    const name = rawName.trim()
    const bad = knowledgeNameError(name, deps.t)
    if (bad) return { success: false, error: bad }
    if (isBuiltinBundle(dirId)) return { success: false, error: deps.t('knowledge.errReadOnly') }
    const target = await resolveTarget(dirId)
    if (!target) return { success: false, error: deps.t('knowledge.errNoSuchDir') }
    if (!dedupeDirEntryName(await namesIn(target.abs), name)) {
      return { success: false, error: deps.t('knowledge.errNameTaken', { name }) }
    }
    try {
      await ensureDir(paths.join(target.abs, name))
    } catch (e) {
      return {
        success: false,
        error: deps.t('knowledge.errCreateFailed', { error: (e as Error).message })
      }
    }
    deps.announceDirChange()
    const dir = target.rel ? `${target.bundle}/${target.rel}` : target.bundle
    return { success: true, id: `${dir}/${name}` }
  }

  async function createEntry(dirId: string, rawTitle: string): Promise<KnowledgeCreateResult> {
    const title = rawTitle.trim()
    if (!title) return { success: false, error: deps.t('knowledge.errEmptyTitle') }
    if (isBuiltinBundle(dirId)) return { success: false, error: deps.t('knowledge.errReadOnly') }
    const target = await resolveTarget(dirId)
    if (!target) return { success: false, error: deps.t('knowledge.errNoSuchDir') }
    const existing = new Set(
      (await namesIn(target.abs)).map((e) => e.normalize('NFC').toLowerCase())
    )
    const file = pickNewEntryFileName(title, existing)
    try {
      await ensureDir(target.abs)
      await fs.writeFile(paths.join(target.abs, file), buildManualEntryText(title))
    } catch (e) {
      return {
        success: false,
        error: deps.t('knowledge.errCreateFailed', { error: (e as Error).message })
      }
    }
    const rel = target.rel ? `${target.rel}/${file}` : file
    deps.recordChange({
      bundle: target.bundle,
      path: rel,
      op: 'Creation',
      actor: HUMAN_CREATE_ACTOR
    })
    return { success: true, id: `${target.bundle}/${rel}` }
  }

  return {
    createBase,
    createFolder,
    createEntry,
    normalizePath: normalizeBundlePath,
    isValidLibraryName
  }
}
