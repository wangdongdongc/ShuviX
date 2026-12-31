/**
 * File preview 服务 —— 为文件预览窗口提供文件内容读取（开不开窗见 previewWindowService）
 *
 * 与 ReadTool 的关键差异：
 *  - 准入判定走 isPathReadAllowed（不弹询问）—— 被动 UI 不应在每次点击时打扰用户
 *  - 返回 FileReadResult discriminated union，二进制/超大/越权状态走专门分支而非抛异常
 *  - 不做 LLM 化处理：无行号 header、无 byte-cap 截断、无 tool_results 持久化、不压缩图片
 *
 * 分类 / 大小门控逻辑全在 @shuvix/agent-runtime 的 previewFile 共享内核里（开不开窗的
 * classifyPreviewFile 同一份）；本文件只做「解析路径 + 注入 Node fs port」。
 */

import { chmod, rename, stat, unlink, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join } from 'path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { previewFile } from '@shuvix/agent-runtime'
import { sessionService } from './sessionService'
import { observeRegistryWrite } from './registryNotes'
import { skillService } from './skillService'
import { isPathWriteAllowed, resolveProjectConfig } from './toolContext'
import { resolveReadPath } from '../utils/toolUtils/pathUtils'
import { controlPlaneFileSystemPort } from '../utils/toolUtils/controlPlaneFsPort'
import { resourceUriForSessionPath } from '@shuvix/chat-protocol/notebookResources'

function sessionResourceUriForPath(sessionId: string, path: string): string | null {
  try {
    return resourceUriForSessionPath(sessionService.getById(sessionId), path)
  } catch {
    return null
  }
}

async function resourceGatewayFor(
  sessionId: string
): Promise<import('@shuvix/agent-runtime').ResourceGateway> {
  const { getDesktopResourceGateway } = await import('./resourceWiring')
  return getDesktopResourceGateway(sessionId)
}
import {
  createDesktopExecFileSystemPort,
  nodeFileSystemPort
} from '../utils/toolUtils/nodeFileSystemPort'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { resolveSessionExecEnv, sessionRuntimeEnvId } from './sessionExecEnv'
import type { FileReadResult } from '@shuvix/chat-protocol/types/filePreview'
import { recordNoteLinks } from './fileLibrary'
import { resolveEnvFilePath } from './fileServing'

/** 远端 / 外部执行面纯文本预览整读上限（避免跨网一次拉回几十 MB 日志） */
export const REMOTE_PREVIEW_TEXT_MAX_BYTES = 5 * 1024 * 1024

const encoder = new TextEncoder()

/**
 * 一条会话里的文件路径 → 绝对路径（相对路径按会话的工作目录解析）—— 与预览 / 回写自己的解析同一个口径，
 * 而且**不建任何目录**：远程访问的 path 点位（files:read / files:write）先用它问安全策略，会话 id 是网络客户端
 * 交来的，不能顺手在 userData 底下按它建临时工作区。会话不在、路径又是相对的 → 原样（读写本来也会失败）
 */
export function resolveSessionFilePath(sessionId: string, path: string): string {
  const workingDirectory = sessionService.getById(sessionId)?.workingDirectory
  return resolveReadPath(path, workingDirectory ?? '')
}

/**
 * 读取预览内容 —— **不做工作目录准入判定**：预览只呈现给用户、不进模型上下文，
 * 而用户对本机文件本来就有完全访问权，拦下工作目录外的文件（~/.shuvix 里的
 * widget 产物等）只会挡路。
 *
 * 曾经按调用方分档（本地渲染进程放行、WebUI 的 HTTP 路由保留判定），WebUI 下线后
 * 只剩本地一种调用方，分档随之取消。
 */
export async function previewSessionFile(sessionId: string, path: string): Promise<FileReadResult> {
  // 逻辑资源目标（含笔记本自身文档与周边相对路径）：经 ResourceProvider 显式定位，不按物理路径猜归属
  const resourceUri = sessionResourceUriForPath(sessionId, path)
  if (resourceUri) {
    try {
      const gateway = await resourceGatewayFor(sessionId)
      const parsed = gateway.parse(resourceUri)
      const localPath =
        parsed && gateway.resolveLocalPath ? await gateway.resolveLocalPath(parsed) : null
      if (!parsed || !localPath) {
        return {
          kind: 'not-allowed',
          path,
          reason: `Resource preview is not supported: ${resourceUri}`
        }
      }
      // displayPath 保留调用方传入的原 path（相对 notebookPath 或 URI），媒体 URL 回来时仍按逻辑资源解析
      return await previewFile(controlPlaneFileSystemPort, localPath, path, {
        inlineBinaryBytes: false
      })
    } catch (err) {
      return {
        kind: 'not-allowed',
        path,
        reason: err instanceof Error ? err.message : String(err)
      }
    }
  }

  const session = sessionService.getById(sessionId)
  const workingDirectory = session?.workingDirectory
  const envId = sessionRuntimeEnvId(sessionId)
  const isNonHostEnv = envId !== HOST_ENVIRONMENT_ID
  // 会话只用来解相对路径：预览窗口借的会话可能已经删了（例如从 md 窗口点开的图，md 窗口一关
  // 它的内存会话就没了），而它交来的永远是绝对路径 —— 那就照读
  const pathIsAbs = isNonHostEnv ? path.startsWith('/') || isAbsolute(path) : isAbsolute(path)
  if (!workingDirectory && !pathIsAbs) {
    return { kind: 'not-allowed', path, reason: 'No active workspace for this session' }
  }

  const absolutePath = resolveEnvFilePath(path, workingDirectory ?? '', isNonHostEnv)
  // 非默认运行环境拥有独立文件系统命名空间
  if (isNonHostEnv) {
    const envPort = createDesktopExecFileSystemPort(
      async () => (await resolveSessionExecEnv(sessionId)).client
    )
    return previewFile(envPort, absolutePath, absolutePath, {
      inlineBinaryBytes: false,
      maxTextBytes: REMOTE_PREVIEW_TEXT_MAX_BYTES
    })
  }
  // 走到这里的物理路径都是执行面路径：外部默认 execd 模式读执行端，纯本机模式读控制面本机盘
  const isRemoteDefaultExec = isExternalDefaultExecd()
  const port = isRemoteDefaultExec ? nodeFileSystemPort : controlPlaneFileSystemPort

  return previewFile(port, absolutePath, absolutePath, {
    inlineBinaryBytes: false,
    ...(isRemoteDefaultExec ? { maxTextBytes: REMOTE_PREVIEW_TEXT_MAX_BYTES } : {})
  })
}

/**
 * 回写文件内容 —— 给中间区的 Markdown live-preview 编辑器自动保存用。
 *
 * 与 WriteTool 的差异同 previewSessionFile：走 isPathWriteAllowed 的同步准入判定，
 * 不弹询问（被动 UI 不应每次自动保存都打断用户）。该判定以 **user 主体**求值 ——
 * 内置防护只作用于 agent，故这里默认放行，想约束就写 subject.kind: [user] 的策略
 * （安全模块迁移前这里是 workspace 硬边界；用户主权原则下已放宽）。
 */
/** 本机原子写：同目录临时文件 + rename（保留权限）；前后包 observeRegistryWrite 回执 */
async function writeLocalAtomicWithRegistryHooks(
  absPath: string,
  content: string,
  envId?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  // 原子写：同目录临时文件 + rename。直接 writeFile 是「先截断后写」，并发读取方
  // （agent 的 read 工具、files.changed 触发的自读）存在读到空/半截文件的窗口 ——
  // 笔记本每 200ms 防抖自动保存，这个窗口是常态而非极端情况。同目录保证同一文件系统
  // （跨设备 rename 不是原子的），watcher 监听父目录按 basename 过滤，本就为原子保存
  // 而设计（见 filesWatcherService 头注释）。
  const tmpPath = join(dirname(absPath), `.${basename(absPath)}.${process.pid}.tmp`)
  // 注册表 md（bot / agent 文件）写入前后告知它的注册表：改名迁移会话绑定 + bot/agent.changed；
  // 技能的 SKILL.md 落在技能根的子目录里，回执归技能自己（skillService.noteFileWritten）
  try {
    const result = await observeRegistryWrite(
      absPath,
      async (): Promise<{ ok: true } | { ok: false; error: string }> => {
        try {
          await writeFile(tmpPath, content, 'utf8')
          // 保住原文件权限（rename 会把 tmp 的默认权限一并带过去）
          const mode = await stat(absPath).then(
            (st) => st.mode,
            () => null
          )
          if (mode !== null) await chmod(tmpPath, mode)
          await rename(tmpPath, absPath)
          return { ok: true }
        } catch (err) {
          await unlink(tmpPath).catch(() => undefined)
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )
    // 笔记里引用了哪些库文件（`embedded` 关联，docs/file-library-design.md §6）：按刚写下的正文重算
    if (result.ok) void recordNoteLinks(absPath, content).catch(() => undefined)
    return result
  } finally {
    // 与 bot / agent 的回执同口径：失败的一笔也回执（半途失败但其实已落盘的那一笔不该漏掉）
    if (envId === undefined) skillService.noteFileWritten(absPath)
    else skillService.noteFileWritten(absPath, envId)
  }
}

export async function writeSessionFile(
  sessionId: string,
  path: string,
  content: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const resourceUri = sessionResourceUriForPath(sessionId, path)
  if (resourceUri) {
    try {
      const gateway = await resourceGatewayFor(sessionId)
      const parsed = gateway.parse(resourceUri)
      const facts = parsed ? await gateway.describe(parsed) : null
      const localPath =
        parsed && gateway.resolveLocalPath ? await gateway.resolveLocalPath(parsed) : null
      if (!parsed || !facts || facts.readonly || !localPath) {
        return { ok: false, error: `Resource is not writable: ${resourceUri}` }
      }
      const config = resolveProjectConfig(sessionId)
      if (!isPathWriteAllowed(config, localPath)) {
        return { ok: false, error: 'Path is not writable (outside workspace)' }
      }
      return await writeLocalAtomicWithRegistryHooks(
        localPath,
        content,
        sessionRuntimeEnvId(sessionId)
      )
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const session = sessionService.getById(sessionId)
  const workingDirectory = session?.workingDirectory
  if (!workingDirectory) return { ok: false, error: 'No active workspace for this session' }

  const envId = sessionRuntimeEnvId(sessionId)
  const isNonHostEnv = envId !== HOST_ENVIRONMENT_ID
  const absolutePath = resolveEnvFilePath(path, workingDirectory, isNonHostEnv)
  const config = resolveProjectConfig(sessionId)
  if (!isPathWriteAllowed(config, absolutePath)) {
    return { ok: false, error: 'Path is not writable (outside workspace)' }
  }

  // 非默认运行环境与外部默认执行环境下的物理路径均为执行面文件，经对应 shuvix-execd 原子写入
  if (isNonHostEnv || isExternalDefaultExecd()) {
    try {
      const client = isNonHostEnv
        ? (await resolveSessionExecEnv(sessionId)).client
        : await getDefaultExecClient()
      await client.writeBytes(absolutePath, encoder.encode(content), {
        createDirs: true,
        atomic: true
      })
      void recordNoteLinks(absolutePath, content).catch(() => undefined)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      skillService.noteFileWritten(absolutePath, envId)
    }
  }

  return writeLocalAtomicWithRegistryHooks(absolutePath, content)
}
