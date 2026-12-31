/**
 * File preview 服务 —— 为文件预览窗口提供文件内容读取（开不开窗见 previewWindowService）
 *
 * 与 ReadTool 的关键差异：
 *  - 准入判定走 isPathReadAllowed（不弹询问）—— 被动 UI 不应在每次点击时打扰用户
 *  - 返回 FileReadResult discriminated union，二进制/超大/越权状态走专门分支而非抛异常
 *  - 不做 LLM 化处理：无行号 header、无 byte-cap 截断、无 tool_results 持久化、不压缩图片
 *
 * 分类 / 大小门控逻辑全在 @shuvix/agent-runtime 的 previewFile 共享内核里（开不开窗的
 * classifyPreviewFile 同一份）；本文件负责「一次解析目标 → 由目标消费 IO」。
 * 网络 `files:read` / `files:write` 的策略判定点也消费同一个 target.policyPath（见 ipc/filesHandlers.ts）。
 */

import { chmod, rename, stat, unlink, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join, posix as posixPath } from 'path'

function absolutePathOfPosix(p: string): string {
  return posixPath.normalize(p)
}
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { previewFile, type ResourceGateway } from '@shuvix/agent-runtime'
import type { ExecClient } from '@shuvix/exec-client'
import type { FileReadResult } from '@shuvix/chat-protocol/types/filePreview'
import { resourceUriForSessionPath } from '@shuvix/chat-protocol/notebookResources'
import { sessionService } from './sessionService'
import { observeRegistryWrite } from './registryNotes'
import { skillService } from './skillService'
import { isPathWriteAllowed, resolveProjectConfig } from './toolContext'
import { controlPlaneFileSystemPort } from '../utils/toolUtils/controlPlaneFsPort'
import {
  createDesktopExecFileSystemPort,
  nodeFileSystemPort
} from '../utils/toolUtils/nodeFileSystemPort'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { resolveSessionExecEnv, sessionRuntimeEnvId } from './sessionExecEnv'
import { recordNoteLinks } from './fileLibrary'
import { resolveEnvFilePath } from './fileServing'

/** 远端 / 外部执行面纯文本预览整读上限（避免跨网一次拉回几十 MB 日志） */
export const REMOTE_PREVIEW_TEXT_MAX_BYTES = 5 * 1024 * 1024

const encoder = new TextEncoder()

function sessionResourceUriForPath(sessionId: string, path: string): string | null {
  try {
    return resourceUriForSessionPath(sessionService.getById(sessionId), path)
  } catch {
    return null
  }
}

async function resourceGatewayFor(sessionId: string): Promise<ResourceGateway> {
  const { getDesktopResourceGateway } = await import('./resourceWiring')
  return getDesktopResourceGateway(sessionId)
}

/**
 * 文件目标的唯一解析结果 —— 网络 path 策略判定（`policyPath`）与实际预览 / 回写 IO 共用同一个对象。
 * 解析过程只算路径与只读元数据，绝不创建目录或文件。
 */
export type SessionFileTarget =
  | {
      kind: 'resource'
      uri: string
      localPath: string
      readonly: boolean
      policyPath: string
      displayPath: string
      sessionId: string
      envId: string
    }
  | {
      kind: 'local'
      absolutePath: string
      policyPath: string
      displayPath: string
      workspaceMissing: boolean
      sessionId: string
    }
  | {
      kind: 'exec'
      absolutePath: string
      policyPath: string
      displayPath: string
      /** `default` 走默认执行面 port（nodeFileSystemPort）；`session` 走会话执行环境 port */
      portKind: 'default' | 'session'
      getClient: () => Promise<ExecClient>
      workspaceMissing: boolean
      workspaceAbsOk: boolean
      sessionId: string
      envId: string
    }
  | {
      kind: 'unavailable'
      previewReason: string
      writeReason: string
      displayPath: string
    }

/**
 * 一次性解析会话里的文件请求路径为明确目标（与 HTTP `fileRoutes.ts` 的 `resolvePreviewTarget` 同思路）：
 * - 逻辑资源（笔记本自身文档、其资源根内相对路径或 `shuvix://` URI）→ Provider `resolveLocalPath` 显式定位；
 * - 其余物理路径 → 按会话执行环境 / 外部默认 execd / 本机解析，不猜控制面物理前缀。
 */
export async function resolveSessionFileTarget(
  sessionId: string,
  path: string
): Promise<SessionFileTarget> {
  const resourceUri = sessionResourceUriForPath(sessionId, path)
  if (resourceUri) {
    try {
      const gateway = await resourceGatewayFor(sessionId)
      const parsed = gateway.parse(resourceUri)
      const localPath =
        parsed && gateway.resolveLocalPath ? await gateway.resolveLocalPath(parsed) : null
      const facts = parsed ? await gateway.describe(parsed) : null
      if (!parsed || !localPath) {
        return {
          kind: 'unavailable',
          previewReason: `Resource preview is not supported: ${resourceUri}`,
          writeReason: `Resource is not writable: ${resourceUri}`,
          displayPath: path
        }
      }
      return {
        kind: 'resource',
        uri: resourceUri,
        localPath,
        // 只读事实与目标一起解析一次：只读资源照常预览（readonly 仅挡写），写前不再重复 describe
        readonly: facts ? facts.readonly : true,
        policyPath: localPath,
        displayPath: path,
        sessionId,
        envId: sessionRuntimeEnvId(sessionId)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        kind: 'unavailable',
        previewReason: msg,
        writeReason: msg,
        displayPath: path
      }
    }
  }

  const session = sessionService.getById(sessionId)
  const workingDirectory = session?.workingDirectory
  const envId = sessionRuntimeEnvId(sessionId)
  const isNonHostEnv = envId !== HOST_ENVIRONMENT_ID
  const pathIsAbs = isNonHostEnv ? path.startsWith('/') || isAbsolute(path) : isAbsolute(path)
  if (!workingDirectory && !pathIsAbs) {
    // 会话无工作目录且为相对路径：读写都会拒绝，不做任何路径探测 / FS 访问
    return {
      kind: 'unavailable',
      previewReason: 'No active workspace for this session',
      writeReason: 'No active workspace for this session',
      displayPath: path
    }
  }
  // 绝对路径且没有工作目录时直接取原路径（不再跑 resolveReadPath 的本地变体探测）
  const absolutePath = workingDirectory
    ? resolveEnvFilePath(path, workingDirectory, isNonHostEnv)
    : isNonHostEnv
      ? absolutePathOfPosix(path)
      : path

  if (isNonHostEnv || isExternalDefaultExecd()) {
    return {
      kind: 'exec',
      absolutePath,
      policyPath: absolutePath,
      displayPath: absolutePath,
      portKind: isNonHostEnv ? 'session' : 'default',
      getClient: isNonHostEnv
        ? async () => (await resolveSessionExecEnv(sessionId)).client
        : getDefaultExecClient,
      workspaceMissing: !workingDirectory,
      workspaceAbsOk: Boolean(!workingDirectory && pathIsAbs),
      sessionId,
      envId
    }
  }

  return {
    kind: 'local',
    absolutePath,
    policyPath: absolutePath,
    displayPath: absolutePath,
    workspaceMissing: Boolean(!workingDirectory && !pathIsAbs),
    sessionId
  }
}

/**
 * 消费已解析目标做预览读取（不重新解析路径）。网络调用方须先对 `target.policyPath` 过网络门再调本函数。
 */
export async function previewSessionTarget(target: SessionFileTarget): Promise<FileReadResult> {
  switch (target.kind) {
    case 'unavailable':
      return { kind: 'not-allowed', path: target.displayPath, reason: target.previewReason }
    case 'resource':
      // displayPath 保留调用方传入的原 path（相对 notebookPath 或 URI），媒体 URL 回来时仍按逻辑资源解析
      return previewFile(controlPlaneFileSystemPort, target.localPath, target.displayPath, {
        inlineBinaryBytes: false
      })
    case 'local':
      if (target.workspaceMissing) {
        return {
          kind: 'not-allowed',
          path: target.displayPath,
          reason: 'No active workspace for this session'
        }
      }
      return previewFile(controlPlaneFileSystemPort, target.absolutePath, target.displayPath, {
        inlineBinaryBytes: false
      })
    case 'exec': {
      if (target.workspaceMissing && !target.workspaceAbsOk) {
        return {
          kind: 'not-allowed',
          path: target.displayPath,
          reason: 'No active workspace for this session'
        }
      }
      const port =
        target.portKind === 'default'
          ? nodeFileSystemPort
          : createDesktopExecFileSystemPort(target.getClient)
      return previewFile(port, target.absolutePath, target.displayPath, {
        inlineBinaryBytes: false,
        maxTextBytes: REMOTE_PREVIEW_TEXT_MAX_BYTES
      })
    }
  }
}

/** 本机原子写：同目录临时文件 + rename（保留权限）；前后包 observeRegistryWrite 回执 */
async function writeLocalAtomicWithRegistryHooks(
  absPath: string,
  content: string,
  envId?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const tmpPath = join(dirname(absPath), `.${basename(absPath)}.${process.pid}.tmp`)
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
    if (result.ok) void recordNoteLinks(absPath, content).catch(() => undefined)
    return result
  } finally {
    // 与 bot / agent 的回执同口径：失败的一笔也回执
    if (envId === undefined) skillService.noteFileWritten(absPath)
    else skillService.noteFileWritten(absPath, envId)
  }
}

/**
 * 消费已解析目标写文件（不重新解析路径；以 user 主体做被动 UI 同步准入）。
 * 网络调用方须先对 `target.policyPath` 过网络 path 门再调本函数。
 */
export async function writeSessionTarget(
  target: SessionFileTarget,
  content: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  switch (target.kind) {
    case 'unavailable':
      return { ok: false, error: target.writeReason }
    case 'resource': {
      try {
        if (target.readonly) {
          return { ok: false, error: `Resource is not writable: ${target.uri}` }
        }
        if (!isPathWriteAllowed(resolveProjectConfig(target.sessionId), target.localPath)) {
          return { ok: false, error: 'Path is not writable (outside workspace)' }
        }
        return await writeLocalAtomicWithRegistryHooks(target.localPath, content, target.envId)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    case 'local': {
      if (target.workspaceMissing) {
        return { ok: false, error: 'No active workspace for this session' }
      }
      if (!isPathWriteAllowed(resolveProjectConfig(target.sessionId), target.absolutePath)) {
        return { ok: false, error: 'Path is not writable (outside workspace)' }
      }
      return writeLocalAtomicWithRegistryHooks(target.absolutePath, content)
    }
    case 'exec': {
      if (target.workspaceMissing) {
        return { ok: false, error: 'No active workspace for this session' }
      }
      if (!isPathWriteAllowed(resolveProjectConfig(target.sessionId), target.absolutePath)) {
        return { ok: false, error: 'Path is not writable (outside workspace)' }
      }
      try {
        const client = await target.getClient()
        await client.writeBytes(target.absolutePath, encoder.encode(content), {
          createDirs: true,
          atomic: true
        })
        void recordNoteLinks(target.absolutePath, content).catch(() => undefined)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      } finally {
        skillService.noteFileWritten(target.absolutePath, target.envId)
      }
    }
  }
}

/**
 * 读取预览内容 —— **不做工作目录准入判定**：预览只呈现给用户、不进模型上下文，
 * 而用户对本机文件本来就有完全访问权。内部统一走「一次解析 + target 消费」。
 */
export async function previewSessionFile(sessionId: string, path: string): Promise<FileReadResult> {
  return previewSessionTarget(await resolveSessionFileTarget(sessionId, path))
}

export async function writeSessionFile(
  sessionId: string,
  path: string,
  content: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  return writeSessionTarget(await resolveSessionFileTarget(sessionId, path), content)
}
