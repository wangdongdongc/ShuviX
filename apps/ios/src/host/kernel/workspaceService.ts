/**
 * Mobile workspace, runtime environment, 9p mount mapping, and native directory browsing service.
 *
 * Centralizes host vs. guest workspace path resolution so Android can reuse this module
 * directly by swapping only the underlying exec drivers.
 */
import { Capacitor } from '@capacitor/core'
import { resolvePosixPath } from '@shuvix/agent-runtime'
import type { Session } from '@shuvix/app-storage'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import {
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment
} from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  assertMountedGuestWorkspace,
  createWorkspacePathMapper,
  isSafeWorkspaceId,
  resolveSessionWorkingDirectory,
  resolveWorkspaceMountSpec,
  tempWorkspacePathOf,
  type WorkspaceMountSpec
} from '@shuvix/chat-protocol/sessionWorkspace'
import type { ExecClient } from '@shuvix/exec-client'
import type {
  CreateDirectoryParams,
  CreateDirectoryResult,
  DirectoryListing,
  ListDirectoriesParams,
  LocateFolderParams
} from '../../../../desktop/src/shared/serverFs'
import { iosUnkernelExecDriver } from '../../runtime/iosUnkernelExecDriver'
import {
  iosHostExecdDriver,
  readNativeWorkspacePaths,
  type NativeWorkspacePaths
} from '../iosHostExecdDriver'
import { iosAppLog } from '../bridge/appLog'
import { DEFAULT_IOS_WORKSPACE_PATHS, IOS_SANDBOX_ENV_ID } from '../bridge/types'

export interface MobileWorkspaceServiceDeps {
  getSession(id: string): Session | undefined
  hasSession(id: string): boolean
  listSessions(): Session[]
  getProjectPath(projectId: string): string | undefined
}

export class MobileWorkspaceService {
  workspacePaths: NativeWorkspacePaths = { ...DEFAULT_IOS_WORKSPACE_PATHS }

  constructor(private readonly deps: MobileWorkspaceServiceDeps) {}

  async loadNativePaths(): Promise<void> {
    if (Capacitor.isNativePlatform() && typeof readNativeWorkspacePaths === 'function') {
      try {
        this.workspacePaths = await readNativeWorkspacePaths()
      } catch (err) {
        iosAppLog.append(
          'warn',
          'workspace',
          `failed to read native workspace paths; using defaults: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  runtimeEnvs(): RuntimeEnvironment[] {
    return [
      {
        id: IOS_SANDBOX_ENV_ID,
        name: 'Alpine Linux (shuvix-execd)',
        kind: 'unikernel',
        builtin: true,
        config: { ...DEFAULT_UNIKERNEL_CONFIG, memoryMiB: 256 },
        capabilities: { mcpViaHost: true },
        createdAt: 0,
        updatedAt: 0
      }
    ]
  }

  resolveRuntimeEnvId(id?: string | null): string {
    // 对外契约：'host' 不在 runtimeEnvs() 中，用户设置/默认环境传入 host 一律归一化为沙箱；
    // 宿主运行时只由内部管理员绑定决定
    if (id && this.runtimeEnvs().some((env) => env.id === id)) return id
    return IOS_SANDBOX_ENV_ID
  }

  /**
   * 宿主机原生工作目录（统一经 `@shuvix/chat-protocol/sessionWorkspace` 计算）：
   *  - 项目成员 → 项目原生目录（位于 `<Documents>/Projects/...` 或用户自选的原生目录）；
   *  - 自带快照的会话（知识库管理员、bot、fork、临时子会话）→ `settings.workingDirectory`；
   *  - 普通临时对话 → `<Library/Application Support>/shuvix/temp_workspace/<sessionId>`（对标桌面）。
   */
  workspaceDirForSession(sessionId: string): string {
    if (!sessionId) return this.workspacePaths.projectsPath
    const session = this.deps.getSession(sessionId)
    if (!session) {
      return isSafeWorkspaceId(sessionId)
        ? tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sessionId)
        : this.workspacePaths.projectsPath
    }
    if (session.settings.knowledgeLibrarian) {
      return (
        session.settings.workingDirectory ||
        tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sessionId)
      )
    }
    const projectPath = session.projectId ? this.deps.getProjectPath(session.projectId) : undefined
    return resolveSessionWorkingDirectory({
      sessionId,
      projectPath,
      settingsWorkingDirectory: session.settings?.workingDirectory,
      tempWorkspaceFor: (sid) => tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sid)
    })
  }

  /** 为运行在 Unkernel（`ios-alpine`）中的会话计算强制 9p 挂载规格 */
  mountSpecForSession(sessionId: string): WorkspaceMountSpec {
    const session = sessionId ? this.deps.getSession(sessionId) : undefined
    const hostWorkingDirectory = this.workspaceDirForSession(sessionId)
    let mountProjectId: string | undefined = session?.projectId ?? undefined
    if (!mountProjectId && session) {
      const workProjId = projectContextIdOf(session)
      const workProjPath = workProjId ? this.deps.getProjectPath(workProjId) : undefined
      if (workProjId && workProjPath && workProjPath === hostWorkingDirectory) {
        mountProjectId = workProjId
      }
    }
    return resolveWorkspaceMountSpec({
      hostWorkingDirectory,
      sessionId: sessionId || undefined,
      projectId: mountProjectId,
      tempWorkspaceBase: this.workspacePaths.tempWorkspacesPath
    })
  }

  /** 非默认宿主运行时（'host'，内嵌 shuvix-execd 直读写原生盘）只给知识库管理员等内部会话用 */
  isHostRuntimeSession(sessionId: string): boolean {
    const row = this.deps.getSession(sessionId)
    return !!row?.settings.knowledgeLibrarian || row?.settings.runtimeEnvId === HOST_ENVIRONMENT_ID
  }

  /** 会话工具与 `<environment>` 所见的工作目录：宿主运行时见原生路径；Unkernel 见强制挂载点 `/workspace/<mountKey>` */
  executionWorkspaceDirForSession(sessionId: string): string {
    if (!sessionId || this.isHostRuntimeSession(sessionId)) {
      return this.workspaceDirForSession(sessionId)
    }
    return this.mountSpecForSession(sessionId).guestPath
  }

  /** 将 Guest 挂载路径（`/workspace/<mountKey>/…`）映射回原生宿主机路径 */
  mapGuestPathToHost(sessionId: string, guestPath: string): string {
    if (!sessionId || this.isHostRuntimeSession(sessionId)) return guestPath
    const spec = this.mountSpecForSession(sessionId)
    return createWorkspacePathMapper(spec.hostPath, spec.guestPath).toHost(guestPath)
  }

  async execClientForSession(sessionId: string): Promise<ExecClient> {
    if (this.isHostRuntimeSession(sessionId)) {
      return await iosHostExecdDriver.ensureClient()
    }
    // 非宿主机运行环境（ios-alpine）：强制将当前会话的宿主机工作目录 9p 挂载进 /workspace/<mountKey>
    const spec = this.mountSpecForSession(sessionId)
    const mounted = await iosUnkernelExecDriver.mountWorkspace(spec.mountKey, spec.hostPath, {
      getHostClient: () => iosHostExecdDriver.ensureClient()
    })
    assertMountedGuestWorkspace(mounted, spec.hostPath)
    return await iosUnkernelExecDriver.ensureClient()
  }

  async realPath(path: string): Promise<string> {
    const client = await iosHostExecdDriver.ensureClient()
    return await client.realpath(path, true)
  }

  async realPathForSession(sessionId: string, path: string): Promise<string> {
    if (!this.isHostRuntimeSession(sessionId)) {
      const client = await this.execClientForSession(sessionId)
      return await client.realpath(path, true)
    }
    const client = await iosHostExecdDriver.ensureClient()
    return await client.realpath(path, true)
  }

  /** 清理已无人引用的宿主机临时对话工作目录（同步卸载 Unkernel 挂载点） */
  async removeTempWorkspaceIfUnused(dir: string, owner: string): Promise<void> {
    if (!dir || !owner) return
    if (this.deps.hasSession(owner)) return
    const stillReferenced = this.deps
      .listSessions()
      .some((row) => row.settings.workingDirectory === dir)
    if (stillReferenced) return
    const spec = resolveWorkspaceMountSpec({
      hostWorkingDirectory: dir,
      sessionId: owner,
      tempWorkspaceBase: this.workspacePaths.tempWorkspacesPath
    })
    await iosUnkernelExecDriver.unmountWorkspace?.(spec.mountKey).catch(() => undefined)
    try {
      const client = await iosHostExecdDriver.ensureClient()
      await client.remove(dir, { recursive: true })
    } catch {
      // Directory may never have been materialized on disk; ignore ENOENT / preview errors.
    }
  }

  locateIosFolder(params: LocateFolderParams): { path: string | null } {
    if (!params || typeof params !== 'object') return { path: null }
    if (params.kind === 'knowledgeEntry') {
      const clean = typeof params.path === 'string' ? params.path.replace(/^\/+/, '').trim() : ''
      if (!clean || clean.includes('\\') || clean.split('/').some((seg) => seg === '..')) {
        return { path: null }
      }
      return { path: `Documents/shuvix/knowledge/${clean}` }
    }
    if (
      params.kind === 'agents' ||
      params.kind === 'policies' ||
      params.kind === 'hooks' ||
      params.kind === 'bots' ||
      params.kind === 'knowledge'
    ) {
      return { path: `Documents/shuvix/${params.kind}` }
    }
    return { path: null }
  }

  /**
   * 浏览宿主机原生文件系统（起点为原生项目区 `<Documents>/Projects`，最高可上溯至 `<Documents>`），
   * 不再列出 Unkernel 虚拟机内部目录。
   */
  async listHostDirectories(params?: ListDirectoriesParams): Promise<DirectoryListing> {
    const MAX_DIR_ENTRIES = 500
    const home = this.workspacePaths.projectsPath
    const boundary = this.workspacePaths.documentsPath
    const raw = typeof params?.path === 'string' ? params.path.trim() : ''
    let target: string
    if (!raw || raw === '~') {
      target = home
    } else if (raw.startsWith('~/')) {
      target = resolvePosixPath(home, raw.slice(2))
    } else {
      target = resolvePosixPath(home, raw)
    }
    const parent =
      target === '/' || target === boundary
        ? null
        : (() => {
            const slash = target.lastIndexOf('/')
            return slash <= 0 ? '/' : target.slice(0, slash)
          })()
    try {
      const client = await iosHostExecdDriver.ensureClient()
      if (target === home && typeof client.mkdir === 'function') {
        await client.mkdir(home, { recursive: true }).catch(() => undefined)
      }
      const rawEntries = await client.readdir(target)
      const dirs = rawEntries
        .filter((e) => e.is_dir && (params?.showHidden || !e.name.startsWith('.')))
        .sort((a, b) => a.name.localeCompare(b.name))
      const truncated = dirs.length > MAX_DIR_ENTRIES
      const entries = dirs.slice(0, MAX_DIR_ENTRIES).map((e) => ({
        name: e.name,
        path: target === '/' ? `/${e.name}` : `${target}/${e.name}`
      }))
      return {
        path: target,
        parent,
        home,
        entries,
        ...(truncated ? { truncated: true } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const codeMatch = /\b(ENOENT|ENOTDIR|EACCES|EPERM)\b/.exec(msg)
      return {
        path: target,
        parent,
        home,
        entries: [],
        error: codeMatch ? codeMatch[1] : msg
      }
    }
  }

  async createHostDirectory(params: CreateDirectoryParams): Promise<CreateDirectoryResult> {
    const name = typeof params?.name === 'string' ? params.name.trim() : ''
    if (!isSafeWorkspaceId(name)) {
      return { ok: false, error: 'EINVAL' }
    }
    const home = this.workspacePaths.projectsPath
    const boundary = this.workspacePaths.documentsPath
    const rawParent = typeof params?.parentPath === 'string' ? params.parentPath.trim() : ''
    const parent = rawParent ? resolvePosixPath(home, rawParent) : home
    const insideBoundary =
      parent === boundary ||
      parent.startsWith(boundary === '/' ? '/' : `${boundary}/`) ||
      parent === home ||
      parent.startsWith(home === '/' ? '/' : `${home}/`)
    if (!insideBoundary) {
      return { ok: false, error: 'EACCES' }
    }
    const target = parent === '/' ? `/${name}` : `${parent}/${name}`
    try {
      const client = await iosHostExecdDriver.ensureClient()
      if (typeof client.mkdir !== 'function') {
        return { ok: false, error: 'ENOSYS' }
      }
      await client.mkdir(target, { recursive: false })
      return { ok: true, path: target }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const codeMatch = /\b(EEXIST|ENOENT|ENOTDIR|EACCES|EPERM)\b/.exec(msg)
      return { ok: false, error: codeMatch ? codeMatch[1] : 'EIO' }
    }
  }
}
