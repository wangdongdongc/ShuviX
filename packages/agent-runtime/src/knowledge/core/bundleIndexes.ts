/**
 * 库 `index.md` 落盘维护（宿主无关，唯一一份）—— 只维护项目库与 bot 库；IO 全走 `FileSystemPort`。
 */
import {
  KNOWLEDGE_FOLDER_DESCRIPTION_MAX,
  buildKnowledgeOutline,
  cleanIndexLine,
  collectFolderDescriptions,
  foldersWithNotes,
  indexPathOf,
  readFolderDescriptions,
  renderBundleIndexes,
  type KnowledgeOutline
} from '../bundleIndex'
import { isProjectionFile, isReservedFile } from '../validate'
import { normalizeBundlePath } from '../bundlePaths'
import type { FileSystemPort } from '../../fileTools/port'
import { BOTS_CONTAINER, PROJECTS_CONTAINER, type KnowledgePaths } from './paths'
import type { BundleScanResult } from './scanner'

function parentDirOf(rel: string): string {
  const norm = rel.replace(/\\/g, '/')
  const cut = norm.lastIndexOf('/')
  return cut < 0 ? '' : norm.slice(0, cut)
}

function isIndexPath(path: string): boolean {
  return /(^|\/)index\.md$/.test(path)
}

export function createBundleIndexStore(deps: {
  paths: KnowledgePaths
  fs: FileSystemPort
  scanBundle: (bundle: string) => Promise<BundleScanResult>
  invalidateScan: (bundle?: string, rel?: string) => void
  warn: (message: string) => void
}): {
  maintainsBundleIndex: (bundle: string) => boolean
  queueFolderDescriptions: (
    bundle: string,
    folders: readonly { folder: string; description: string }[]
  ) => boolean
  syncBundleIndexes: (bundle: string) => Promise<string[]>
  bundleOutline: (bundle: string) => Promise<KnowledgeOutline | null>
} {
  const { paths, fs } = deps
  const pending = new Map<string, Map<string, string>>()

  function maintainsBundleIndex(bundle: string): boolean {
    const container = bundle.split('/')[0]
    return container === PROJECTS_CONTAINER || container === BOTS_CONTAINER
  }

  function queueFolderDescriptions(
    bundle: string,
    folders: readonly { folder: string; description: string }[]
  ): boolean {
    if (!maintainsBundleIndex(bundle)) return false
    const queue = pending.get(bundle) ?? new Map<string, string>()
    for (const { folder, description } of folders) {
      const path = normalizeBundlePath(folder).replace(/\/+$/, '')
      const line = cleanIndexLine(description, KNOWLEDGE_FOLDER_DESCRIPTION_MAX)
      if (path && line) queue.set(path, line)
    }
    if (queue.size === 0) return false
    pending.set(bundle, queue)
    return true
  }

  async function pruneEmptyDirs(bundle: string, rel: string): Promise<void> {
    const root = paths.bundleDir(bundle).replace(/\\/g, '/').replace(/\/+$/, '')
    const fileAbs = paths.bundleFilePath(bundle, rel).replace(/\\/g, '/')
    const cut = fileAbs.lastIndexOf('/')
    let dir = cut < 0 ? root : fileAbs.slice(0, cut)
    while (dir.length > root.length && dir.startsWith(root)) {
      try {
        if ((await fs.readdir(dir)).some((e) => e.name === 'index.md')) return
        await fs.remove?.(dir)
      } catch {
        return
      }
      const c = dir.lastIndexOf('/')
      dir = c < 0 ? root : dir.slice(0, c)
    }
  }

  async function syncBundleIndexes(bundle: string): Promise<string[]> {
    if (!maintainsBundleIndex(bundle) || !(await fs.stat(paths.bundleDir(bundle)))) {
      pending.delete(bundle)
      return []
    }
    const scan = await deps.scanBundle(bundle)
    const queued = pending.get(bundle)
    pending.delete(bundle)
    const reserved = scan.files.filter((f) => isIndexPath(f.path) && isReservedFile(f.path))
    const generated = reserved.filter((f) => isProjectionFile(f.path, f.text))
    const handwritten = new Set(
      reserved.filter((f) => !isProjectionFile(f.path, f.text)).map((f) => f.path)
    )

    const dirs = foldersWithNotes(scan.notes)
    const descriptions = collectFolderDescriptions(generated)
    for (const [folder, description] of queued ?? []) {
      if (dirs.has(folder)) descriptions.set(folder, description)
    }

    const existing = new Map(generated.map((f) => [f.path, f.text]))
    const rendered = renderBundleIndexes(scan.notes, {
      descriptions,
      rootIndex: existing.get(indexPathOf(''))
    })
    const changed: string[] = []
    for (const [dir, text] of rendered) {
      const rel = indexPathOf(dir)
      if (handwritten.has(rel) || existing.get(rel) === text) continue
      try {
        await fs.writeFile(paths.bundleFilePath(bundle, rel), text)
        changed.push(rel)
      } catch (err) {
        deps.warn(`failed to write ${bundle}/${rel}: ${(err as Error).message}`)
      }
    }
    for (const rel of existing.keys()) {
      const dir = parentDirOf(rel)
      if (rendered.has(dir)) continue
      try {
        if (fs.remove) await fs.remove(paths.bundleFilePath(bundle, rel))
        changed.push(rel)
        await pruneEmptyDirs(bundle, rel)
      } catch (err) {
        deps.warn(`failed to remove ${bundle}/${rel}: ${(err as Error).message}`)
      }
    }
    for (const rel of changed) deps.invalidateScan(bundle, rel)
    return changed
  }

  async function bundleOutline(bundle: string): Promise<KnowledgeOutline | null> {
    if (!(await fs.stat(paths.bundleDir(bundle)))) return null
    const scan = await deps.scanBundle(bundle)
    const root = scan.files.find((f) => f.path === indexPathOf(''))
    const descriptions =
      root && isProjectionFile(root.path, root.text)
        ? readFolderDescriptions(root.text)
        : new Map<string, string>()
    return buildKnowledgeOutline(scan.notes, descriptions)
  }

  return { maintainsBundleIndex, queueFolderDescriptions, syncBundleIndexes, bundleOutline }
}

export type BundleIndexStore = ReturnType<typeof createBundleIndexStore>
