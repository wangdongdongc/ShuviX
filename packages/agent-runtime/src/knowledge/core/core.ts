/**
 * `KnowledgeCore` —— 知识库业务核心统一门面（宿主无关，唯一一份）。
 *
 * 组合路径、会话库解析、扫描缓存、检索、index.md 维护、变更去抖管线与 git 提交、手动新建与清单投影。
 * 桌面与 iOS 各自只实现 `KnowledgeCoreDeps` 中的端口（fs、目录快照、文件枚举、git 环境、目录元数据、事件出口），
 * 不再各自维护扫描/解析/新建/提交逻辑。
 */
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { FileSystemPort } from '../../fileTools/port'
import type { GitEnv } from '../../git/env'
import type { KnowledgeSearchHit } from '../knowledgeTool'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { isBuiltinBundle, isValidLibraryName, type KnowledgePaths } from './paths'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import { KNOWLEDGE_BOT_BASE, KNOWLEDGE_PROJECT_BASE } from '@shuvix/chat-protocol/knowledge'
import { createKnowledgePaths, type KnowledgePathsOptions } from './paths'
import { createKnowledgeScanner, type BundleScanResult } from './scanner'
import { createKnowledgeSearch } from './searchIndex'
import { createBundleIndexStore } from './bundleIndexes'
import { createKnowledgeRepoCommits } from './repoCommits'
import { createKnowledgeChangePipeline } from './changesPipeline'
import { createSessionKnowledgeResolver, type SessionKnowledgeCatalog } from './sessionResolve'
import { createKnowledgeEntriesLister } from './entriesList'
import { createAsyncKnowledgeCreator } from './createAsync'
import type { KnowledgeCreateResult } from './createOps'
import type { KnowledgeEntry, KnowledgeMentionEntry } from '@shuvix/chat-protocol/knowledge'
import type { SessionBundleTarget, KnowledgeBaseOption } from './sessionResolve'
import type { KnowledgeGuideBase } from '../knowledgeGuide'
import type { KnowledgeBaseInfo } from '../knowledgeTool'
import type { KnowledgeCommitEvent } from './repoCommits'
import type { KnowledgeChange } from './changesPipeline'
import type { KnowledgeOutline } from '../bundleIndex'

export interface KnowledgeCoreDeps {
  paths: KnowledgePathsOptions
  fs: FileSystemPort
  /** bundle 内 `.md` 相对路径列表（宿主可经 ExecClient.listFiles 或本地 ripgrep） */
  listMarkdownFiles: (dir: string) => Promise<{ files: string[]; truncated: boolean }>
  /** 同步目录快照（只给目录名即可）：桌面 readdirSync，iOS 预取目录快照 */
  listSubdirectoriesSync: (dir: string) => string[]
  dirExistsSync: (path: string) => boolean
  gitEnvFor: (dir: string) => GitEnv
  publish: (event: AppEvent) => void
  catalog: SessionKnowledgeCatalog
  /** 项目/ bot 是否可作为未建目录落点（create resolveDir 用） */
  projectExists: (id: string) => boolean
  botExists: (key: string) => boolean
  t: (key: string, vars?: Record<string, unknown>) => string
  warn: (message: string) => void
  info?: (message: string) => void
  now?: () => Date
  debounceMs?: number
}

export function createKnowledgeCore(deps: KnowledgeCoreDeps): {
  createBase: (rawName: string) => Promise<KnowledgeCreateResult>
  createFolder: (dirId: string, rawName: string) => Promise<KnowledgeCreateResult>
  createEntry: (dirId: string, rawTitle: string) => Promise<KnowledgeCreateResult>
  scanForDir: (dir: string) => Promise<BundleScanResult>
  searchForDir: (
    query: string,
    opts: { limit: number; bundleDir: string }
  ) => Promise<KnowledgeSearchHit[]>
  removeEntries: (
    source: { bundle?: string; dir: string },
    entries: readonly string[],
    movedTo: string,
    actor?: string
  ) => Promise<Array<{ entry: string; reason: string }>>
  listKnowledgeEntries: () => Promise<{
    entries: KnowledgeEntry[]
    root: string
    userRoot: string
    dirs: string[]
    bundleNames: Record<string, string>
    bundleDirs: Record<string, string>
  }>
  listKnowledgeMentionEntries: (sessionId: string) => Promise<KnowledgeMentionEntry[]>
  enabledTargets: (rootSessionId: string) => { name: string; target: SessionBundleTarget }[]
  resolveBase: (
    rootSessionId: string,
    base: string
  ) => Promise<SessionBundleTarget | { error: string }>
  selectedBaseNames: (rootSessionId: string) => string[]
  sessionBundle: (rootSessionId: string) => SessionBundleTarget | { error: string }
  projectBaseNamed: (
    rootSessionId: string,
    project: string
  ) => SessionBundleTarget | { error: string }
  enabledBaseChoices: (rootSessionId: string) => KnowledgeGuideBase[]
  enabledBaseGuide: (rootSessionId: string) => Promise<KnowledgeGuideBase[]>
  listBases: (rootSessionId: string) => Promise<KnowledgeBaseInfo[]>
  knowledgeBaseOptions: (rootSessionId?: string) => {
    options: KnowledgeBaseOption[]
    selected: string[]
    explicit: boolean
  }
  builtinManualDir: () => string | null
  ensureBundleRepo: (bundle: string, opts?: { exclude?: readonly string[] }) => Promise<void>
  queueKnowledgeCommit: (
    bundle: string,
    batchPaths: readonly string[],
    event: KnowledgeCommitEvent
  ) => void
  flushKnowledgeCommits: () => Promise<void>
  recordKnowledgeChange: (change: KnowledgeChange) => void
  recordFolderDescriptions: (
    bundle: string,
    folders: readonly { folder: string; description: string }[],
    actor?: string
  ) => void
  notifyKnowledgeFileChanged: (
    absPath: string,
    meta: { kind: 'write' | 'edit' | 'delete'; actor?: string; isDirectory?: boolean },
    locate?: (abs: string) => { bundle: string; rel: string } | null
  ) => void
  flushKnowledgeChanges: () => Promise<void>
  refreshBuiltinKnowledge: () => void
  maintainsBundleIndex: (bundle: string) => boolean
  queueFolderDescriptions: (
    bundle: string,
    folders: readonly { folder: string; description: string }[]
  ) => boolean
  syncBundleIndexes: (bundle: string) => Promise<string[]>
  bundleOutline: (bundle: string) => Promise<KnowledgeOutline | null>
  searchBundle: (
    bundle: string,
    query: string,
    opts: { limit: number }
  ) => Promise<KnowledgeSearchHit[]>
  invalidateKnowledgeSearch: (bundle?: string) => void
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
  paths: {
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
  }
  fs: FileSystemPort
  isBuiltinBundle: (id: string) => boolean
  bundleIdOfDir: (dir: string) => string | null
  librarianTargetForBundle: (rawBundle: string) => {
    dir: string
    bundle: string
    baseAlias: string
    label: string
    folderDescriptions?: boolean
  } | null
  recordFileToolChange: (e: { portPath: string; kind: 'write' | 'edit' | 'delete' }) => void
} {
  const paths: KnowledgePaths = createKnowledgePaths(deps.paths)

  const scanner = createKnowledgeScanner({
    paths,
    fs: deps.fs,
    listMarkdownFiles: deps.listMarkdownFiles,
    listSubdirectoriesSync: deps.listSubdirectoriesSync,
    dirExists: deps.dirExistsSync,
    warn: deps.warn
  })

  const search = createKnowledgeSearch({ scanBundle: scanner.scanBundle, warn: deps.warn })
  const indexStore = createBundleIndexStore({
    paths,
    fs: deps.fs,
    scanBundle: scanner.scanBundle,
    invalidateScan: scanner.invalidateKnowledgeScan,
    warn: deps.warn
  })

  const repo = createKnowledgeRepoCommits({
    paths,
    gitEnvFor: deps.gitEnvFor,
    fileExists: async (abs) => (await deps.fs.stat(abs)) !== null,
    warn: deps.warn,
    ...(deps.info ? { info: deps.info } : {})
  })

  const changes = createKnowledgeChangePipeline({
    paths,
    publish: deps.publish,
    invalidateScan: scanner.invalidateKnowledgeScan,
    knownKnowledgePaths: scanner.knownKnowledgePaths,
    invalidateSearch: search.invalidateKnowledgeSearch,
    ensureBundleRepo: repo.ensureBundleRepo,
    syncBundleIndexes: indexStore.syncBundleIndexes,
    queueFolderDescriptions: indexStore.queueFolderDescriptions,
    queueKnowledgeCommit: repo.queueKnowledgeCommit,
    flushKnowledgeCommits: repo.flushKnowledgeCommits,
    listAllBuiltinBundleIds: scanner.listAllBuiltinBundleIds,
    warn: deps.warn,
    ...(deps.debounceMs !== undefined ? { debounceMs: deps.debounceMs } : {})
  })

  const sessionResolve = createSessionKnowledgeResolver({
    paths,
    dirExists: deps.dirExistsSync,
    listUserLibraries: scanner.listUserLibraries,
    outline: indexStore.bundleOutline,
    catalog: deps.catalog
  })

  const entries = createKnowledgeEntriesLister({
    paths,
    scanAllBundles: scanner.scanAllBundles,
    scanBundle: scanner.scanBundle,
    listBundleDirs: scanner.listBundleDirs,
    enabledTargets: sessionResolve.enabledTargets,
    projectNameOf: (bundle) => {
      const id = bundle.split('/')[1]
      return id ? deps.catalog.projectById(id)?.name : undefined
    },
    botDisplayNameOf: deps.catalog.botDisplayNameOf,
    projectNameForSession: (sessionId) => {
      const row = deps.catalog.session(sessionId)
      const pid = projectContextIdOf(
        row ? { projectId: row.projectId ?? null, settings: row.settings } : undefined
      )
      return pid ? deps.catalog.projectById(pid)?.name : undefined
    },
    botLabelForSession: (sessionId) => {
      const key = deps.catalog.botKeyOfSession(sessionId)
      return key ? deps.catalog.botDisplayNameOf(key) : undefined
    },
    ...(deps.now ? { now: deps.now } : {})
  })

  const creator = createAsyncKnowledgeCreator({
    paths,
    fs: deps.fs,
    listBundles: scanner.listBundles,
    projectExists: deps.projectExists,
    botExists: deps.botExists,
    recordChange: changes.recordKnowledgeChange,
    announceDirChange: () => {
      scanner.invalidateKnowledgeScan()
      deps.publish({ type: 'knowledge.changed' })
    },
    t: deps.t
  })

  const bundleIdOfDir = (dir: string): string | null =>
    paths.locateBundle(`${dir.replace(/[/\\]+$/, '')}/probe.md`)?.bundle ?? null

  async function scanForDir(dir: string): Promise<BundleScanResult> {
    const located = bundleIdOfDir(dir)
    if (!located) return { bundle: '', files: [], concepts: [], notes: [] }
    return scanner.scanBundle(located)
  }

  async function searchForDir(
    query: string,
    opts: { limit: number; bundleDir: string }
  ): Promise<KnowledgeSearchHit[]> {
    const located = bundleIdOfDir(opts.bundleDir)
    return located ? search.searchBundle(located, query, { limit: opts.limit }) : []
  }

  async function removeEntries(
    source: { bundle?: string; dir: string },
    entries: readonly string[],
    movedTo: string,
    actor?: string
  ): Promise<Array<{ entry: string; reason: string }>> {
    const bundle = source.bundle ?? bundleIdOfDir(source.dir)
    if (!bundle) return entries.map((entry) => ({ entry, reason: 'its base was not found' }))
    const failed: Array<{ entry: string; reason: string }> = []
    for (const entry of entries) {
      try {
        if (!deps.fs.remove) throw new Error('remove not supported')
        await deps.fs.remove(paths.bundleFilePath(bundle, entry))
        changes.recordKnowledgeChange({
          bundle,
          path: entry,
          op: 'Deletion',
          ...(actor ? { actor } : {}),
          movedTo
        })
      } catch (err) {
        const code = (err as { code?: string }).code
        failed.push({
          entry,
          reason: code ? `could not be deleted (${code})` : 'could not be deleted'
        })
      }
    }
    return failed
  }

  /** 文件工具 onFileChange（FileChangeEvent）→ bundle 变更管线（桌面与 iOS 共用一份映射） */
  function recordFileToolChange(e: { portPath: string; kind: 'write' | 'edit' | 'delete' }): void {
    const located = paths.locateBundle(e.portPath)
    if (!located || isBuiltinBundle(located.bundle)) return
    changes.recordKnowledgeChange({
      bundle: located.bundle,
      path: located.rel,
      op: e.kind === 'delete' ? 'Deletion' : 'Update'
    })
  }

  /** 右键菜单「知识库管理员」：按 bundle id 解析建临时会话所需的 dir / baseAlias / label（内置库只读不给建） */
  function librarianTargetForBundle(rawBundle: string): {
    dir: string
    bundle: string
    baseAlias: string
    label: string
    folderDescriptions?: boolean
  } | null {
    const bundle = (rawBundle || '').trim().replace(/^\/+|\/+$/g, '')
    if (!bundle || isBuiltinBundle(bundle)) return null
    const segs = bundle.split('/')
    if (segs[0] === 'projects' && segs.length === 2 && segs[1]) {
      const project = deps.catalog.projectById(segs[1])
      if (!project || isHiddenProjectId(project.id)) return null
      const canonical = `projects/${project.id}`
      return {
        bundle: canonical,
        dir: paths.bundleDir(canonical),
        baseAlias: KNOWLEDGE_PROJECT_BASE,
        label: `project "${project.name || project.id}"`,
        folderDescriptions: true
      }
    }
    if (segs[0] === 'bots' && segs.length === 2 && segs[1]) {
      const key = segs[1]
      if (!deps.botExists(key)) return null
      const canonical = `bots/${key}`
      const name = deps.catalog.botDisplayNameOf(key)?.trim()
      return {
        bundle: canonical,
        dir: paths.bundleDir(canonical),
        baseAlias: KNOWLEDGE_BOT_BASE,
        label: name ? `bot "${name}"` : 'bot',
        folderDescriptions: true
      }
    }
    if (segs[0] === 'knowledge' && segs.length === 2 && isValidLibraryName(segs[1])) {
      const wanted = segs[1].normalize('NFC')
      const match = scanner.listUserLibraries().find((n) => n.normalize('NFC') === wanted)
      if (!match) return null
      const canonical = `knowledge/${match}`
      return {
        bundle: canonical,
        dir: paths.bundleDir(canonical),
        baseAlias: match,
        label: `knowledge base "${match}"`
      }
    }
    return null
  }

  return {
    paths,
    fs: deps.fs,
    isBuiltinBundle,
    bundleIdOfDir,
    librarianTargetForBundle,
    recordFileToolChange,
    ...scanner,
    ...search,
    ...indexStore,
    ...changes,
    ...repo,
    ...sessionResolve,
    ...entries,
    createBase: creator.createBase,
    createFolder: creator.createFolder,
    createEntry: creator.createEntry,
    scanForDir,
    searchForDir,
    removeEntries
  }
}

export type KnowledgeCore = ReturnType<typeof createKnowledgeCore>
