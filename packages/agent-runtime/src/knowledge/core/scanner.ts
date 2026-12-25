/**
 * 知识库扫描与缓存（宿主无关，唯一一份）—— 文件枚举走注入的 `listMarkdownFiles`，
 * 内容/stat 走 `FileSystemPort`；目录清单走同步目录快照端口（桌面直接 readdirSync，iOS 用内存目录快照）。
 */
import { isProjectionFile, isReservedFile } from '../validate'
import { normalizeBundlePath } from '../bundlePaths'
import { readKnowledgeNote, type KnowledgeConcept, type KnowledgeNote } from '../conceptFile'
import type { BundleFile } from '../validate'
import type { FileSystemPort } from '../../fileTools/port'
import {
  BOTS_CONTAINER,
  PROJECTS_CONTAINER,
  builtinBundleId,
  isValidLibraryName,
  userBundleId,
  type KnowledgePaths
} from './paths'

const SCAN_LIMIT = 20000
const DIR_LIMIT = 500

interface CacheEntry {
  mtimeMs: number
  size: number
  text: string
  concept: KnowledgeConcept | null
  note: KnowledgeNote | null
}

export interface BundleScanResult {
  bundle: string
  files: BundleFile[]
  concepts: KnowledgeConcept[]
  notes: KnowledgeNote[]
}

export interface KnowledgeScannerDeps {
  paths: KnowledgePaths
  fs: FileSystemPort
  listMarkdownFiles: (dir: string) => Promise<{ files: string[]; truncated: boolean }>
  /** 返回该目录下子目录名（未过滤隐藏也可，共享层统一过滤排序） */
  listSubdirectoriesSync: (dir: string) => string[]
  dirExists: (path: string) => boolean
  warn: (message: string) => void
}

export function createKnowledgeScanner(deps: KnowledgeScannerDeps): {
  listProjectBundles: () => string[]
  listBotBundles: () => string[]
  listUserLibraries: () => string[]
  listBundleDirs: (bundle: string, limit?: number) => string[]
  listBuiltinBundles: () => string[]
  listAllBuiltinBundleIds: () => string[]
  listBundles: () => string[]
  scanBundle: (bundle: string) => Promise<BundleScanResult>
  scanAllBundles: () => Promise<BundleScanResult[]>
  knownKnowledgePaths: () => ReadonlySet<string>
  invalidateKnowledgeScan: (bundle?: string, rel?: string) => void
} {
  const { paths, fs } = deps
  const cache = new Map<string, CacheEntry>()

  function subdirectories(dir: string): string[] {
    try {
      return deps
        .listSubdirectoriesSync(dir)
        .filter((d) => !d.startsWith('.'))
        .sort()
    } catch {
      return []
    }
  }

  function listProjectBundles(): string[] {
    return subdirectories(paths.bundleDir(PROJECTS_CONTAINER)).map(
      (d) => `${PROJECTS_CONTAINER}/${d}`
    )
  }

  function listBotBundles(): string[] {
    return subdirectories(paths.bundleDir(BOTS_CONTAINER)).map((d) => `${BOTS_CONTAINER}/${d}`)
  }

  function listUserLibraries(): string[] {
    return subdirectories(paths.getUserKnowledgeRoot()).filter(isValidLibraryName)
  }

  function listBundleDirs(bundle: string, limit = DIR_LIMIT): string[] {
    const out: string[] = []
    const walk = (abs: string, prefix: string): void => {
      for (const name of subdirectories(abs)) {
        if (out.length >= limit) return
        const rel = prefix ? `${prefix}/${name}` : name
        out.push(rel)
        walk(paths.join(abs, name), rel)
      }
    }
    walk(paths.bundleDir(bundle), '')
    return out
  }

  function listBuiltinBundles(): string[] {
    return listAllBuiltinBundleIds().filter((bundle) => deps.dirExists(paths.bundleDir(bundle)))
  }

  function listAllBuiltinBundleIds(): string[] {
    return subdirectories(paths.getBuiltinKnowledgeRoot())
      .filter(isValidLibraryName)
      .map(builtinBundleId)
  }

  function listBundles(): string[] {
    return [
      ...listProjectBundles(),
      ...listBotBundles(),
      ...listUserLibraries().map(userBundleId),
      ...listBuiltinBundles()
    ]
  }

  async function listBundleFiles(bundle: string): Promise<string[]> {
    const dir = paths.bundleDir(bundle)
    if (!(await fs.stat(dir))) return []
    const { files, truncated } = await deps.listMarkdownFiles(dir)
    if (truncated) deps.warn(`knowledge scan truncated at ${SCAN_LIMIT} files in ${bundle}`)
    return files.map(normalizeBundlePath).sort()
  }

  async function scanBundle(bundle: string): Promise<BundleScanResult> {
    const rels = await listBundleFiles(bundle)
    const live = new Set(rels.map((r) => `${bundle}/${r}`))
    for (const key of cache.keys()) {
      if (key.startsWith(`${bundle}/`) && !live.has(key)) cache.delete(key)
    }

    const files: BundleFile[] = []
    const concepts: KnowledgeConcept[] = []
    const notes: KnowledgeNote[] = []
    for (const rel of rels) {
      const key = `${bundle}/${rel}`
      const abs = paths.bundleFilePath(bundle, rel)
      const st = await fs.stat(abs).catch(() => null)
      if (!st) {
        cache.delete(key)
        continue
      }
      const hit = cache.get(key)
      let entry = hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size ? hit : null
      if (!entry) {
        const text = await fs.readFile(abs).catch((e: unknown) => {
          deps.warn(`failed to read ${key}: ${(e as Error).message}`)
          return null
        })
        if (text === null) continue
        const note = isProjectionFile(rel, text)
          ? null
          : readKnowledgeNote(text, rel, {
              entry: !isReservedFile(rel),
              warn: (msg) => deps.warn(`${key}: ${msg}`)
            })
        entry = { mtimeMs: st.mtimeMs, size: st.size, text, concept: note?.concept ?? null, note }
        cache.set(key, entry)
      }
      files.push({ path: rel, text: entry.text })
      if (entry.concept) concepts.push(entry.concept)
      if (entry.note) notes.push(entry.note)
    }
    return { bundle, files, concepts, notes }
  }

  async function scanAllBundles(): Promise<BundleScanResult[]> {
    return Promise.all(listBundles().map((b) => scanBundle(b)))
  }

  function knownKnowledgePaths(): ReadonlySet<string> {
    return new Set(cache.keys())
  }

  function invalidateKnowledgeScan(bundle?: string, rel?: string): void {
    if (bundle === undefined) {
      cache.clear()
      return
    }
    if (rel === undefined) {
      for (const key of cache.keys()) if (key.startsWith(`${bundle}/`)) cache.delete(key)
      return
    }
    cache.delete(`${bundle}/${normalizeBundlePath(rel)}`)
  }

  return {
    listProjectBundles,
    listBotBundles,
    listUserLibraries,
    listBundleDirs,
    listBuiltinBundles,
    listAllBuiltinBundleIds,
    listBundles,
    scanBundle,
    scanAllBundles,
    knownKnowledgePaths,
    invalidateKnowledgeScan
  }
}
