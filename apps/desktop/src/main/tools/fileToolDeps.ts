/**
 * 桌面文件工具 deps —— 给共享 createFileToolSuite 注入桌面端适配（Node fs / fileTime / 绝对路径 /
 * 桌面 SecurityContext）。read/write/edit/move/delete 共用同一份装配；read 额外注入内容解码器。
 *
 * 配置（workingDirectory / 会话权限表）按工具执行时机动态解析（resolveProjectConfig、安全上下文的 getVars），
 * 故 resolvePath / security 内部都走惰性 thunk，保证拿到最新值（对齐原 ReadTool/WriteTool 行为）。
 */
import {
  DELETE_DESCRIPTION,
  MOVE_DESCRIPTION,
  type EditTextDriver,
  type FileToolDeps,
  type ReadDecoders
} from '@shuvix/agent-runtime'
import { SepError } from '@shuvix/exec-client'
import { posix as posixPath } from 'node:path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { createWorkspacePathMapper } from '@shuvix/chat-protocol/sessionWorkspace'
import {
  controlPlaneFileSystemPort,
  isControlPlanePath
} from '../utils/toolUtils/controlPlaneFsPort'
import {
  createDesktopExecFileSystemPort,
  nodeFileSystemPort
} from '../utils/toolUtils/nodeFileSystemPort'
import { resolveReadPath, resolveToCwd } from '../utils/toolUtils/pathUtils'
import { isShuvixUri } from '@shuvix/chat-protocol/resourceUri'
import {
  getReadTime,
  assertNotModifiedSinceRead,
  assertNotModifiedSinceReadAsync,
  assertVersionNotModified,
  recordRead,
  recordReadVersion,
  withFileLock
} from '../utils/toolUtils/fileTime'
import { getDesktopResourceGateway } from '../services/resourceWiring'
import {
  expectedToolRemoteCwd,
  isToolRemoteExecEnv,
  resolveToolExecEnv,
  toolRuntimeEnvId
} from './toolExecEnv'
import {
  resolveProjectConfig,
  getDesktopSecurityContext,
  isSessionDocument,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import { agentActorOf, withCallAgent } from '../services/toolAgent'
import { appEventBus } from '../utils/appEventBus'
// 纯路径算术，不带扫描 / git / 检索依赖 —— 故直接引子模块而非 services/knowledge 入口
import { isBuiltinBundle, locateBundle } from '../services/knowledge/knowledgePaths'
import { t } from '../i18n'
import { policyCheckHint } from '../services/policyCheckHint'
import { botScheduleHint } from '../services/botScheduleHint'
import { policyBotAccessHint } from '../services/botAccessHint'
import {
  describeLibraryItem,
  forgetNoteLinks,
  libraryFileOf,
  recordNoteLinks
} from '../services/fileLibrary'
import { parseLibraryLink } from '@shuvix/chat-protocol/fileLibrary'

export const READ_DESCRIPTION =
  "Read a file, a directory or a web page (http/https URL). Text files (including HTML and IPYNB) come back with line numbers (page with offset/limit); a directory as a sorted list of entries; PNG, JPEG, GIF, WebP and BMP images come back as images. A web page is converted to Markdown (JSON, XML and other text come back as they are; a local .html file is read as source). Pages load with ShuviX's browser, including the sites the user is signed in to there; one that still needs a login or a human check comes back refused or nearly empty until the user has opened it in ShuviX's browser and signed in or passed the check. For PDF, Office documents, or archives, inspect them in the execution environment using CLI tools via bash."
export const WRITE_DESCRIPTION =
  'Write a file: created if missing, overwritten if present. Parent directories are created.'
export const EDIT_DESCRIPTION =
  'Replace exact text in a file. `oldText` must match exactly, whitespace included.'

/**
 * 知识库变更管线模块（按需加载：它带着扫描 / git / 检索 / dao 依赖，普通写入不该为它付加载成本，文件工具的
 * 单测也不该因此被拖进数据库初始化）。所有回调共用一次加载 —— move 一次就回调两条；加载失败下次重来
 */
let knowledgeModule: Promise<typeof import('../services/knowledge')> | null = null
function loadKnowledgeModule(): Promise<typeof import('../services/knowledge')> {
  knowledgeModule ??= import('../services/knowledge').catch((err: unknown) => {
    knowledgeModule = null
    throw err
  })
  return knowledgeModule
}

/** 笔记本会话自己那份文档只经 doc_* 改：write / edit 碰它时给模型的话 */
export const SESSION_DOCUMENT_REFUSAL =
  "This is the document open in this notebook session. Change it with doc_edit or doc_insert, so the change lands in the user's editor; write and edit are for other files."

/** 落在某个**可写** bundle 里的路径 → bundle 相对路径；内置库（只读）与 bundle 之外一律 null */
export function bundleRelOf(absPath: string): string | null {
  const located = locateBundle(absPath)
  return located && !isBuiltinBundle(located.bundle) ? located.rel : null
}

function rethrowEditSepError(err: unknown, displayPath: string, signal?: AbortSignal): never {
  const code = err instanceof SepError ? err.code : (err as { code?: unknown } | null)?.code
  if (signal?.aborted || code === 'CANCELLED' || code === 'ECANCELED') {
    throw new Error(TOOL_ABORTED)
  }
  if (code === 'ENOENT' || code === 'EISDIR') {
    throw new Error(`File not found: ${displayPath}`)
  }
  if (code === 'ECONFLICT') {
    throw new Error(
      `File ${displayPath} has been modified since it was last read; please read it again before modifying it.`
    )
  }
  if (code === 'EEDIT_NOOP') {
    throw new Error(
      `No change produced: ${displayPath} — newText is identical to oldText; provide a newText that differs.`
    )
  }
  if (code === 'EINVAL' || code === 'EEDIT_NOT_FOUND' || code === 'EEDIT_MULTIPLE') {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`${displayPath}: ${msg}`)
  }
  throw err
}

export function makeDesktopFileToolDeps(ctx: ToolContext, decoders?: ReadDecoders): FileToolDeps {
  const sid = ctx.sessionId
  const isRemote = (): boolean => isToolRemoteExecEnv(sid)
  const isMountedRemote = (): boolean => toolRuntimeEnvId(sid) !== HOST_ENVIRONMENT_ID
  let cachedRemoteCwd: string | undefined
  let cachedMapGuestPath: ((guestPath: string) => string) | undefined
  const mapGuestToHost = (p: string): string => {
    if (!isMountedRemote()) return p
    if (cachedMapGuestPath) return cachedMapGuestPath(p)
    const hostRoot = resolveProjectConfig(sid).workingDirectory
    const guestRoot = cachedRemoteCwd ?? expectedToolRemoteCwd(sid)
    return createWorkspacePathMapper(hostRoot, guestRoot).toHost(p)
  }
  const remotePort = createDesktopExecFileSystemPort(async () => {
    const env = await resolveToolExecEnv(sid)
    if (env.remoteCwd) cachedRemoteCwd = env.remoteCwd
    if (env.mapGuestPath) cachedMapGuestPath = env.mapGuestPath
    return env.client
  })

  // 控制面内部路径（如知识库管理员、笔记本编辑 /config 下的 md）恒走控制面本机 fs，
  // 避免在外部默认 shuvix-execd（双容器）模式下把控制面 /config 文件误发给执行容器
  const portForPath = (p: string): FileToolDeps['port'] => {
    if (isRemote() && !isMountedRemote() && isControlPlanePath(p)) {
      return controlPlaneFileSystemPort
    }
    return isRemote() ? remotePort : nodeFileSystemPort
  }
  const dynamicPort: FileToolDeps['port'] = {
    stat: (p) => portForPath(p).stat(p),
    readTextLines: (p) => portForPath(p).readTextLines(p),
    readFile: (p) => portForPath(p).readFile(p),
    readBytes: (p, offset, length) => portForPath(p).readBytes(p, offset, length),
    writeFile: (p, content) => portForPath(p).writeFile(p, content),
    readdir: (p) => portForPath(p).readdir(p),
    readLink: (p) => portForPath(p).readLink!(p),
    rename: async (from, to) => {
      const srcPort = portForPath(from)
      const dstPort = portForPath(to)
      if (srcPort !== dstPort) {
        const err = new Error(
          `Cannot rename across control-plane and execution-plane filesystems: "${from}" -> "${to}"`
        ) as NodeJS.ErrnoException
        err.code = 'EXDEV'
        throw err
      }
      await srcPort.rename!(from, to)
    },
    remove: (p) => portForPath(p).remove!(p)
  }

  // 执行面原生两阶段文本编辑（shuvix-execd fs.edit_text）：
  // 匹配、BOM/行尾保留、capped diff 计算与落盘全部在执行面原地完成，零整文件跨网传输；
  // 控制面本地路径（/config、/data、bots、policies、knowledge 等，且非挂载远端环境）返回 null
  // 原地走 controlPlaneFileSystemPort 本地 applyEdit，既免 execd 跳转又能直接复用内存文本供 writtenNote / 契约审阅。
  const editText: EditTextDriver = {
    skipPostAskMtimeCheck: () => isRemote(),
    async preview(portPath, params, signal) {
      if (signal?.aborted) throw new Error(TOOL_ABORTED)
      if (!isMountedRemote() && isControlPlanePath(portPath)) {
        return null
      }
      const env = await resolveToolExecEnv(sid)
      if (env.remoteCwd) cachedRemoteCwd = env.remoteCwd
      if (env.mapGuestPath) cachedMapGuestPath = env.mapGuestPath
      try {
        const res = await env.client.editText(portPath, {
          oldText: params.oldText,
          newText: params.newText,
          dryRun: true,
          signal
        })
        return {
          diff: res.diff,
          firstChangedLine: res.first_changed_line,
          contentSha256: res.content_sha256,
          isShuvixMd: res.is_shuvix_md
        }
      } catch (err) {
        rethrowEditSepError(err, params.path, signal)
      }
    },
    async apply(portPath, params, signal) {
      if (signal?.aborted) throw new Error(TOOL_ABORTED)
      const env = await resolveToolExecEnv(sid)
      if (env.remoteCwd) cachedRemoteCwd = env.remoteCwd
      if (env.mapGuestPath) cachedMapGuestPath = env.mapGuestPath
      try {
        const res = await env.client.editText(portPath, {
          oldText: params.oldText,
          newText: params.newText,
          dryRun: false,
          expectedSha256: params.expectedSha256,
          signal
        })
        return {
          diff: res.diff,
          firstChangedLine: res.first_changed_line,
          mtimeMs: res.mtime_ms,
          isShuvixMd: res.is_shuvix_md
        }
      } catch (err) {
        rethrowEditSepError(err, params.path, signal)
      }
    }
  }

  const resourceGateway = getDesktopResourceGateway(sid)

  return {
    port: dynamicPort,
    editText,
    guards: {
      hasReadTime: (p) => !!getReadTime(sid, p),
      assertNotModifiedSinceRead: async (p) => {
        if (isShuvixUri(p)) {
          const parsed = resourceGateway.parse(p)
          const st = parsed ? await resourceGateway.stat(parsed) : null
          assertVersionNotModified(sid, p, st?.version ?? null)
          return
        }
        if (isRemote()) {
          await assertNotModifiedSinceReadAsync(sid, p, async (path) => {
            const st = await portForPath(path).stat(path)
            return st ? st.mtimeMs : null
          })
          return
        }
        assertNotModifiedSinceRead(sid, p)
      },
      recordRead: (p) => recordRead(sid, p),
      withFileLock: (p, fn) => withFileLock(p, fn)
    },
    // read 用 resolveReadPath（含 macOS/NFD/弯引号变体探测）；write/edit 用 resolveToCwd；
    // 远程 POSIX 运行环境统一按 POSIX 路径解析到远程工作目录
    resolvePath: (p, mode) => {
      if (isRemote()) {
        const base = isMountedRemote()
          ? (cachedRemoteCwd ?? expectedToolRemoteCwd(sid))
          : (cachedRemoteCwd ?? resolveProjectConfig(sid).workingDirectory)
        return posixPath.isAbsolute(p) ? posixPath.normalize(p) : posixPath.resolve(base, p)
      }
      const cwd = resolveProjectConfig(sid).workingDirectory
      return mode === 'read' ? resolveReadPath(p, cwd) : resolveToCwd(p, cwd)
    },
    security: (() => {
      const base = getDesktopSecurityContext(ctx, () => resolveProjectConfig(sid))
      return {
        ...base,
        enforcePath: (mode, resolvedPath, opts) =>
          base.enforcePath(mode, mapGuestToHost(resolvedPath), opts)
      }
    })(),
    // 契约 md 写后盖章的溯源字段用它（派生 agent 的 ctx.sessionId 即根会话 id）
    sessionId: sid,
    // OKF 知识库分支：落在某个 bundle 里的 md 落盘后校验 + 盖 `generated`（actor 按这次调用现取：
    // 会话级装配的工具被同一会话的每个 agent 共用，章盖成发起写入的那个）。给的是 bundle 相对路径 ——
    // 诊断与条目路径都按 bundle 内的位置说话。
    // 内置库（应用包里的只读说明书）不当 bundle 看：不盖章、不回执 —— 写入本身由策略拒
    knowledge: {
      locate: (p) => bundleRelOf(p),
      actor: (call) => agentActorOf(withCallAgent(ctx, call))
    },
    // 笔记本会话的文档只经 doc_*：那样改动才落在用户的编辑器里（虚影、等停手、不进撤销栈）。
    // 这是体验上的分流，不是安全门：查不出来（会话行读不到等）就放行，写入照常过路径门
    refuseWrite: (p) => {
      try {
        return isSessionDocument(sid, p) ? SESSION_DOCUMENT_REFUSAL : null
      } catch {
        return null
      }
    },
    // 写下一份管远程访问或自动脱敏的策略 → 回执里提一句 `shuvix policy check`（policyCheckHint.ts）；点名了 bot 的
    // 策略 → 那个 bot 定时运行时能不问就做什么（botAccessHint.ts）；写下一份 bot 文件 → 它的定时接下来几次什么时候
    // 触发，以及同样的权限核对（botScheduleHint.ts）
    writtenNote: (path, text) => policyWrittenNote(path, text) ?? botScheduleHint(path, text),
    decoders,
    // 文件库链接（`read shuvix://file/<id>`，docs/file-library-design.md §9）：解成库里那件的文件，权限走 `library`
    // 客体 —— 用户在本会话发送过、或在本会话的笔记里放进来的直接读，其余询问（ask-on-library-access）
    library: {
      match: (p) => parseLibraryLink(p)?.itemId ?? null,
      describe: (id) => describeLibraryItem(id, sid),
      resolve: (id) => libraryFileOf(id)?.path ?? null,
      get port() {
        return isRemote() ? controlPlaneFileSystemPort : undefined
      }
    },
    resources: resourceGateway,
    recordResourceVersion: (uri, version) => recordReadVersion(sid, uri, version),
    abortError: TOOL_ABORTED,
    labels: {
      read: t('tool.readLabel'),
      write: t('tool.writeLabel'),
      edit: t('tool.editLabel'),
      move: t('tool.moveLabel'),
      delete: t('tool.deleteLabel')
    },
    descriptions: {
      read: READ_DESCRIPTION,
      write: WRITE_DESCRIPTION,
      edit: EDIT_DESCRIPTION,
      move: MOVE_DESCRIPTION,
      delete: DELETE_DESCRIPTION
    },
    // write/edit/move/delete 成功 → 发布 files.changed（带绝对路径，桌面 UI 路径空间即绝对路径）。
    // chokidar 不监听 'change' 事件 → 已存在文件的内容编辑全靠这里触发预览刷新。
    // move 到这里是两次（源 delete、目标 write）。挪走 / 删掉一整个目录时不给 paths：文件树里目录条目
    // 带结尾斜杠、其下已加载的条目也得跟着变，按「未知」保守整体刷新
    onFileChange: ({ portPath, kind, isDirectory }, call) => {
      const hostPath = mapGuestToHost(portPath)
      const root = resolveProjectConfig(sid).workingDirectory
      if (root) {
        appEventBus.publish(
          isDirectory
            ? { type: 'files.changed', root }
            : { type: 'files.changed', root, paths: [hostPath], kind }
        )
      }
      // 笔记里引用了哪些库文件（`embedded` 关联，docs/file-library-design.md §6）：写了就按新正文重算，删了就清掉。
      // 整个目录的挪动、删除不在这里跟：失效的笔记关联由管理页打开时校验（L2）
      if (!isDirectory) {
        if (kind === 'delete') forgetNoteLinks(hostPath)
        else void recordNoteLinks(hostPath).catch(() => undefined)
      }
      // 落在某个 bundle 里的改动进变更管线（git 提交 + knowledge.changed），模块按需加载（loadKnowledgeModule）
      if (bundleRelOf(hostPath) !== null) {
        const actor = agentActorOf(withCallAgent(ctx, call))
        const dir = isDirectory ? { isDirectory: true } : {}
        void loadKnowledgeModule()
          .then((m) => m.notifyKnowledgeFileChanged(hostPath, { kind, actor, ...dir }))
          .catch(() => {
            /* 变更管线是增益能力：加载失败不影响已完成的写入 */
          })
      }
    }
  }
}

/** 策略文件的回执附言：`shuvix policy check` 那一句，再接点名的 bot 的权限核对；都没有回 null */
function policyWrittenNote(path: string, text: string): string | null {
  const notes = [policyCheckHint(path, text), policyBotAccessHint(path, text)].filter(
    (n): n is string => !!n
  )
  return notes.length > 0 ? notes.join('\n\n') : null
}
