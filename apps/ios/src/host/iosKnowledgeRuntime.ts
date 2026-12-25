/**
 * iOS 知识库运行时适配层 —— 业务逻辑（路径命名空间、解析链、扫描/检索、OKF 写入规则、变更/git 管线、
 * 管理员队列调度与临时会话生命周期）全部来自 `@shuvix/agent-runtime` 共享的 `KnowledgeCore`、
 * `KnowledgeAgentManager` 与 `createKnowledgeTool`；本文件只提供 iOS 宿主 I/O 端口与回调接线：
 *
 * - 文件系统：内嵌宿主 `shuvix-execd`（`ExecClient`）上的 `createExecFileSystemPort`；
 * - git：宿主 JS isomorphic-git 跑，对象读写经 `createExecGitFsClient` 落原生文件系统；
 * - 管理员会话：纯内存 `EphemeralSessionStore`（不写目录、不落会话列表），`runtimeEnvId = 'host'`，
 *   cwd = 原生 `bundleDir`，绑定 `knowledge-writer` 档案 + `next` 工具；
 * - 目录同步快照：在需要同步 `dirExists` / `listSubdirectoriesSync` 前由宿主预取刷新。
 */
import './nodeBufferPolyfill'
import {
  KnowledgeAgentManager,
  KnowledgeTool,
  type KnowledgeAgentManagerDeps,
  NextTool,
  KNOWLEDGE_LIBRARIAN_CONTRACT,
  KNOWLEDGE_WRITER_PROFILE_NAME,
  createKnowledgeCore,
  createKnowledgeTool,
  knowledgeAclDerivedEntries,
  posixJoin,
  type GitAuthor,
  type KnowledgeCore,
  type KnowledgeCoreDeps
} from '@shuvix/agent-runtime'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import { prepareNewSession, type EphemeralSessionStore, type Session } from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import {
  createExecFileSystemPort,
  createExecGitFsClient,
  type ExecClient
} from '@shuvix/exec-client'
import { builtinManualRawFiles } from './iosBuiltinRegistries'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import { KNOWLEDGE_TOOL_NAME } from '@shuvix/agent-runtime'

export interface IosKnowledgeRuntimeDeps {
  hostBaseAbs: string
  getClient: () => Promise<ExecClient>
  ephemeral: EphemeralSessionStore<Session>
  getSessionRow: (sessionId: string) => Session | undefined
  openDurableSession: KnowledgeAgentManagerDeps['openSession']
  sessionAgentIdentity: (
    sessionId: string,
    conversationId: number
  ) => { profileName: string; getModelConfig?: () => { model?: string } } | undefined
  closeSession: (sessionId: string) => Promise<void>
  signalsReady: (sessionId: string) => Promise<void>
  isInFront: (sessionId: string) => boolean
  projectById: (
    id: string
  ) =>
    | { id: string; name: string; knowledgeEnabled?: boolean; knowledgeProjectId?: string | null }
    | undefined
  activeProjects: () => Array<{ id: string; name: string }>
  activeProjectIdForSession: (sessionId: string) => string | null
  projectKnowledgeBases?: (projectId: string) => string[] | undefined
  botKeyOfSession: (sessionId: string) => string | null
  botDisplayNameOf: (key: string) => string | undefined
  emitAppEvent: (event: AppEvent) => void
  t: (key: string, vars?: Record<string, unknown>) => string
  language: () => string
  enforceProjectBaseAcl: (
    sessionId: string,
    dir: string,
    access: 'read' | 'write',
    ctx: { toolCallId?: string; signal?: AbortSignal; description?: string }
  ) => Promise<void>
  deleteAclCache: (sessionId: string) => Promise<void> | void
  afterTaskFinish?: (sessionId: string, dir: string) => Promise<void>
  log: (level: 'info' | 'warn', message: string) => void
}

const FALLBACK_GIT_AUTHOR: GitAuthor = { name: 'ShuviX', email: 'shuvix@localhost' }

function actorToken(value: string | undefined, fallback: string): string {
  const cleaned = (value ?? '').trim().replace(/\s+/g, '-')
  return cleaned || fallback
}

export class IosKnowledgeRuntime {
  readonly core: KnowledgeCore
  readonly manager: KnowledgeAgentManager
  readonly hostBaseAbs: string
  readonly ephemeral: EphemeralSessionStore<Session>
  private readonly getClient: () => Promise<ExecClient>
  private initPromise: Promise<void> | null = null
  private readonly deps: IosKnowledgeRuntimeDeps
  private readonly dirSubdirs = new Map<string, string[]>()
  private readonly knownDirs = new Set<string>()
  private readonly toolCache = new Map<string, KnowledgeTool>()
  private readonly externalDeleteListeners = new Set<(sessionId: string) => void>()
  private refreshInflight: Promise<void> | null = null

  constructor(deps: IosKnowledgeRuntimeDeps) {
    this.deps = deps
    this.hostBaseAbs = deps.hostBaseAbs
    this.getClient = deps.getClient
    this.ephemeral = deps.ephemeral

    const userRoot = posixJoin(this.hostBaseAbs, 'knowledge')
    const shuvixRoot = posixJoin(this.hostBaseAbs, 'knowledge-shuvix')
    const builtinRoot = posixJoin(this.hostBaseAbs, '.shuvix-knowledge-builtin')
    const builtinShuvixDir = posixJoin(builtinRoot, 'shuvix')
    this.knownDirs.add(builtinShuvixDir)

    const pathsDeps: KnowledgeCoreDeps['paths'] = {
      getUserRoot: () => userRoot,
      getShuvixRoot: () => shuvixRoot,
      getBuiltinRoot: () => builtinRoot,
      join: posixJoin,
      dirExists: (p) => this.knownDirs.has(p) || this.dirSubdirs.has(p),
      language: () => deps.language(),
      builtinDisplayName: () => deps.t('knowledge.builtinBaseName')
    }

    this.core = createKnowledgeCore({
      paths: pathsDeps,
      fs: createExecFileSystemPort(deps.getClient),
      listMarkdownFiles: async (dir) => {
        const client = await deps.getClient()
        const r = await client.listFiles({
          cwd: dir,
          globs: ['*.md'],
          exclude_globs: ['.git', '.git/**'],
          include_hidden: false,
          limit: 20000
        })
        return { files: r.files.map((f) => f.path), truncated: r.truncated }
      },
      listSubdirectoriesSync: (dir) => this.dirSubdirs.get(dir) ?? [],
      dirExistsSync: (p) => this.knownDirs.has(p) || this.dirSubdirs.has(p),
      gitEnvFor: (dir) => ({
        fs: createExecGitFsClient(deps.getClient),
        dir,
        resolveAuthorFallback: async () => FALLBACK_GIT_AUTHOR
      }),
      publish: (event) => deps.emitAppEvent(event),
      catalog: {
        session: (id) => deps.getSessionRow(id) as never,
        sessionProject: (id) => deps.getSessionRow(id) as never,
        projectKnowledgeBases: deps.projectKnowledgeBases
          ? (id) => deps.projectKnowledgeBases!(id)
          : undefined,
        projectById: (id) => deps.projectById(id) as never,
        activeProjects: () => deps.activeProjects() as never,
        botKeyOfSession: (id) => deps.botKeyOfSession(id),
        botDisplayNameOf: (key) => deps.botDisplayNameOf(key)
      },
      projectExists: (id) => !!deps.projectById(id),
      botExists: (key) => !!deps.botDisplayNameOf(key),
      t: deps.t,
      warn: (message) => deps.log('warn', message),
      info: (message) => deps.log('info', message)
    })

    this.manager = new KnowledgeAgentManager({
      createSession: (bundleDir, binding, title) =>
        this.createEphemeralSession(bundleDir, binding, title),
      openSession: deps.openDurableSession,
      sessionExists: (id) => this.ephemeral.has(id),
      signalsReady: (id) => deps.signalsReady(id),
      isInFront: (id) => deps.isInFront(id),
      deleteSession: async (id) => {
        await this.removeEphemeralSession(id)
      },
      onExternalDelete: (listener) => {
        this.externalDeleteListeners.add(listener)
      },
      afterTaskFinish: deps.afterTaskFinish,
      publishChanged: () => deps.emitAppEvent({ type: 'knowledge.librariansChanged' }),
      idleMs: 30 * 60 * 1000,
      now: () => Date.now(),
      librarianTitle: () => deps.t('knowledge.librarianTitle'),
      log: (level, message) => deps.log(level, message)
    })
  }

  /** 懒初始化一次：内置手册落盘 + 目录快照预热（同步构造后首次用到知识库前 await） */
  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.materializeBuiltinManual()
        await this.refreshDirSnapshot()
      })().catch((err) => {
        this.initPromise = null
        throw err
      })
    }
    return this.initPromise
  }

  recordFileToolChange(e: { portPath: string; kind: 'write' | 'edit' | 'delete' }): void {
    this.core.recordFileToolChange(e)
  }

  /** 把随包内置手册解到宿主磁盘 `<builtinRoot>/shuvix/<lang>/`，使扫描/git/工具端口与桌面同一磁盘管线。 */
  private async materializeBuiltinManual(): Promise<void> {
    const root = this.core.paths.getBuiltinKnowledgeRoot()
    const writePromises: Promise<unknown>[] = []
    for (const [fullPath, content] of Object.entries(builtinManualRawFiles())) {
      const m = fullPath.match(/\/shuvix\/(en|ja|zh)\/([^/]+\.md)$/)
      if (!m) continue
      const target = posixJoin(root, 'shuvix', m[1], m[2])
      writePromises.push(
        this.getClient().then((c) =>
          c.writeBytes(target, new TextEncoder().encode(content), { createDirs: true })
        )
      )
    }
    await Promise.all(writePromises)
  }

  /** 预取目录快照，让共享 resolver / scanner 的同步 `dirExistsSync` / `listSubdirectoriesSync` 读到真实目录。 */
  async refreshDirSnapshot(): Promise<void> {
    if (this.refreshInflight) return this.refreshInflight
    const p = (async () => {
      const nextSubdirs = new Map<string, string[]>()
      const nextDirs = new Set<string>([
        this.core.paths.getBuiltinKnowledgeRoot(),
        posixJoin(this.core.paths.getBuiltinKnowledgeRoot(), 'shuvix')
      ])
      const queue: Array<{ dir: string; depth: number }> = [
        { dir: this.core.paths.getUserKnowledgeRoot(), depth: 0 },
        { dir: this.core.paths.getShuvixKnowledgeRoot(), depth: 0 },
        { dir: this.core.paths.getBuiltinKnowledgeRoot(), depth: 0 }
      ]
      let visited = 0
      while (queue.length > 0 && visited < 4000) {
        const { dir, depth } = queue.shift()!
        if (nextSubdirs.has(dir)) continue
        visited++
        try {
          const entries = await this.core.fs.readdir(dir)
          nextDirs.add(dir)
          const dirs = entries
            .filter((e) => e.isDirectory && !e.name.startsWith('.'))
            .map((e) => e.name)
            .sort()
          nextSubdirs.set(dir, dirs)
          if (depth < 4) {
            for (const name of dirs) {
              queue.push({ dir: posixJoin(dir, name), depth: depth + 1 })
            }
          }
        } catch {
          // 目录尚不存在（首次写入前不预建库目录）：子目录列表为空，exists 保持 false
          nextSubdirs.set(dir, [])
        }
      }
      this.dirSubdirs.clear()
      for (const [k, v] of nextSubdirs) this.dirSubdirs.set(k, v)
      this.knownDirs.clear()
      for (const d of nextDirs) this.knownDirs.add(d)
    })().finally(() => {
      this.refreshInflight = null
    })
    this.refreshInflight = p
    return p
  }

  private async createEphemeralSession(
    bundleDir: string,
    binding: KnowledgeLibrarianBinding,
    title: string
  ): Promise<string> {
    const sessionId = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `kb-eph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const effectiveTitle = title || this.deps.t('knowledge.librarianTitle')
    const row = prepareNewSession({
      id: sessionId,
      title: effectiveTitle,
      defaultTitle: effectiveTitle,
      projectId: null,
      parentId: null,
      now: Date.now(),
      settings: {
        workingDirectory: bundleDir,
        knowledgeLibrarian: binding,
        runtimeEnvId: 'host',
        enabledTools: []
      }
    })
    this.ephemeral.retired.delete(sessionId)
    this.ephemeral.rows.set(sessionId, row)
    return sessionId
  }

  /** 删除一个临时会话（运行时关闭 + 纯内存行/存储/ACL 清理），不落库。 */
  async removeEphemeralSession(sessionId: string): Promise<void> {
    this.ephemeral.rows.delete(sessionId)
    this.toolCache.delete(sessionId)
    const storage = this.ephemeral.storages.get(sessionId)
    this.ephemeral.storages.delete(sessionId)
    this.ephemeral.retired.add(sessionId)
    // MemoryStorage 纯内存（retainedStorageView 的 close 也是空操作）：从 Map 移除后即交 GC 回收，无需 close 参数
    try {
      await this.deps.closeSession(sessionId)
    } catch {
      /* already closed */
    }
    try {
      await this.deps.deleteAclCache(sessionId)
    } catch {
      /* acl cache cleanup best-effort */
    }
    for (const listener of [...this.externalDeleteListeners]) {
      try {
        listener(sessionId)
      } catch {
        /* listener isolation */
      }
    }
  }

  knowledgeAclEntriesFor(sessionId: string): ReturnType<typeof knowledgeAclDerivedEntries> {
    return knowledgeAclDerivedEntries(this.core.enabledTargets(sessionId))
  }

  /** 会话挂载的 `knowledge` 工具（共享 KnowledgeTool + iOS host 端口回调，按 sessionId 复用实例）。 */
  knowledgeToolRegistration(sessionId: string): ToolRegistration {
    const cached = this.toolCache.get(sessionId)
    if (cached) return cached as unknown as ToolRegistration
    const self = this
    const tool = createKnowledgeTool({
      label: this.deps.t(BUILTIN_TOOL_PRESENTATIONS[KNOWLEDGE_TOOL_NAME].labelKey),
      abortError: 'Aborted',
      port: this.core.fs,
      sessionId,
      workingDirectory: this.deps.getSessionRow(sessionId)?.settings.workingDirectory,
      librarianPlainPaths: true,
      resolveBase: async (base) => {
        await this.refreshDirSnapshot()
        return this.core.resolveBase(sessionId, base)
      },
      listBases: async () => {
        await this.refreshDirSnapshot()
        return this.core.listBases(sessionId)
      },
      scan: async (dir) => {
        await this.refreshDirSnapshot()
        const { files, concepts, notes } = await this.core.scanForDir(dir)
        return { files, concepts, notes }
      },
      search: async (query, opts) => {
        await this.refreshDirSnapshot()
        return this.core.searchForDir(query, opts)
      },
      actor: (call) => self.actorOfSession(sessionId, call?.conversationId),
      now: () => new Date(),
      enqueueAdmin: (job, run) => this.manager.enqueue(job, run),
      isAdmin: (call) => {
        const convId = call?.conversationId
        const identity = convId !== undefined ? self.durableIdentity(sessionId, convId) : undefined
        return identity?.profileName === KNOWLEDGE_WRITER_PROFILE_NAME
      },
      afterWrite: (e) => {
        const bundle = this.core.bundleIdOfDir(e.bundleDir)
        if (!bundle) return
        this.core.recordKnowledgeChange({
          bundle,
          path: e.path,
          op: 'Update',
          actor: e.actor
        })
      },
      saveFolderDescriptions: (e) => {
        const bundle = this.core.bundleIdOfDir(e.bundleDir)
        if (!bundle) return
        this.core.recordFolderDescriptions(bundle, e.folders, e.actor)
      },
      resolveProjectBase: async (project) => this.core.projectBaseNamed(sessionId, project),
      authorizeProjectBase: async (target, access, run) => {
        await this.deps.enforceProjectBaseAcl(sessionId, target.dir, access, {
          ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
          ...(run.signal ? { signal: run.signal } : {}),
          ...(run.purpose ? { description: run.purpose } : {})
        })
      },
      removeEntries: async (source, entries, ctx) =>
        this.core.removeEntries(
          { ...(source.bundle ? { bundle: source.bundle } : {}), dir: source.dir },
          entries,
          ctx.movedTo,
          ctx.actor
        )
    })
    this.toolCache.set(sessionId, tool)
    return tool as unknown as ToolRegistration
  }

  /** 管理员根锁 `next` 工具（与桌面 `librarianNextTool()` 同一 schema 与 repeatable）。 */
  librarianNextTool(): ToolRegistration {
    return new NextTool(KNOWLEDGE_LIBRARIAN_CONTRACT.schema, {
      repeatable: true
    }) as unknown as ToolRegistration
  }

  private durableIdentity(
    sessionId: string,
    conversationId: number
  ): { profileName: string; getModelConfig?: () => { model?: string } } | undefined {
    try {
      return this.deps.sessionAgentIdentity(sessionId, conversationId)
    } catch {
      return undefined
    }
  }

  private actorOfSession(sessionId: string, conversationId: number | undefined): string {
    const identity =
      conversationId !== undefined ? this.durableIdentity(sessionId, conversationId) : undefined
    const profile = actorToken(identity?.profileName, 'agent')
    let model: string | undefined
    try {
      model = identity?.getModelConfig?.()?.model
    } catch {
      model = undefined
    }
    return `shuvix-${profile}/${actorToken(model, 'unknown')}`
  }
}
