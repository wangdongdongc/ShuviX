/**
 * 把本机文件交给页面的那几样共用的读法 —— 桌面的自定义协议（`customProtocols.ts`：`shuvix-preview://` /
 * `shuvix-lib://`）与网络服务的 HTTP 路由（`frontend/network/fileRoutes.ts`：`/files/*`、`/lib/*`，
 * server mode phase D）用的是同一份（纯的 MIME 表与 Range 解析在 `utils/fileResponse.ts`）：
 *
 *  - `resolvePreviewFilePath`：预览资源的路径解析（相对路径按会话的工作目录，与 files.read 同口径；`shown:` 引用
 *    是会话自己的图片快照，`library:` 引用是文件库里的一件）；
 *  - `readSandboxLib`：交互图沙箱的库 —— 只按名字查白名单，命中回随包文件（进程内缓存，读失败不缓存）。
 *
 * 不碰 Electron：两种外壳（protocol.handle 的 Response、node:http 的 ServerResponse）各自拼应答。
 * 用户裁决：**不限路径**（与改造前的协议一样，给什么路径读什么）。
 */
import { readFile } from 'fs/promises'
import { join, posix as posixPath } from 'path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { SANDBOX_LIBS } from '@shuvix/chat-protocol/utils/interactiveFence'
import type { ExecClient } from '@shuvix/exec-client'
import { sessionService } from './sessionService'
import { resolveProjectConfig } from './toolContext'
import { resolveReadPath } from '../utils/toolUtils/pathUtils'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { resourceUriForSessionPath } from '@shuvix/chat-protocol/notebookResources'

function sessionResourceUriForPath(sessionId: string, rawPath: string): string | null {
  try {
    return resourceUriForSessionPath(sessionService.getById(sessionId), rawPath)
  } catch {
    return null
  }
}
import { sessionRuntimeEnvId, resolveSessionExecEnv } from './sessionExecEnv'
import { getSandboxLibsDir } from '../utils/paths'
import { shownImagePathOfRef } from './shownImages'
import { libraryPathOfRef } from './fileLibrary'

/**
 * 预览 / 流式资源的目标归属：
 * - `local`：控制面本机磁盘（`node:fs` 直接流式读）；
 * - `exec`：执行面（Unkernel 等非默认环境或双容器外部默认 execd 的执行面路径），经 `shuvix-execd` `fs.read_stream` 流式透传。
 */
export type PreviewFileTarget =
  | { kind: 'local'; absolutePath: string }
  | {
      kind: 'exec'
      absolutePath: string
      sessionId: string
      /** 传给安全策略 judgePath 的路径（本机映射路径或绝对路径本身） */
      policyPath: string
      getClient: () => Promise<ExecClient>
    }

/**
 * 非默认执行环境 / 本机环境的路径解析（与 filePreviewService 共用同一份口径，纯 POSIX 解析不建目录）。
 */
export function resolveEnvFilePath(
  path: string,
  workingDirectory: string,
  isNonHostEnv: boolean
): string {
  if (isNonHostEnv && (workingDirectory.startsWith('/') || path.startsWith('/'))) {
    if (posixPath.isAbsolute(path)) return posixPath.normalize(path)
    return workingDirectory ? posixPath.resolve(workingDirectory, path) : path
  }
  return resolveReadPath(path, workingDirectory)
}

/**
 * 解析预览请求路径属于控制面本地还是某个执行面（决定走 node:fs 流式还是 execClient.readStream）。
 *
 * 安全不变量：`sessionService.getById(sessionId)` 不存在时**绝不**调 `resolveProjectConfig(sessionId)`
 * （它会在 userData 下按任意传入的会话 id 建临时目录），直接按空工作目录走本机兼容解析。
 */
export function resolvePreviewTarget(sessionId: string, rawPath: string): PreviewFileTarget {
  // 文件库引用与 shown 快照恒在控制面本地磁盘
  const library = libraryPathOfRef(rawPath)
  if (library) return { kind: 'local', absolutePath: library }
  const shown = shownImagePathOfRef(sessionId, rawPath)
  if (shown) return { kind: 'local', absolutePath: shown }

  const session = sessionService.getById(sessionId)
  if (!session) return { kind: 'local', absolutePath: resolveReadPath(rawPath, '') }
  const workingDirectory = resolveProjectConfig(sessionId).workingDirectory
  const envId = sessionRuntimeEnvId(sessionId)

  if (envId !== HOST_ENVIRONMENT_ID) {
    const absolutePath = resolveEnvFilePath(rawPath, workingDirectory, true)
    return {
      kind: 'exec',
      absolutePath,
      sessionId,
      policyPath: absolutePath,
      getClient: async () => (await resolveSessionExecEnv(sessionId)).client
    }
  }
  const absolutePath = resolveEnvFilePath(rawPath, workingDirectory, false)
  if (isExternalDefaultExecd()) {
    return {
      kind: 'exec',
      absolutePath,
      sessionId,
      policyPath: absolutePath,
      getClient: getDefaultExecClient
    }
  }
  return { kind: 'local', absolutePath }
}

/**
 * 带 `shuvix://` 逻辑资源支持的预览目标解析（customProtocols / 网络 `/files/preview` 用）：
 * 逻辑资源经 ResourceGateway 的 `resolveLocalPath` 显式定位到控制面本机文件；非资源路径走普通分流。
 */
export async function resolvePreviewTargetAsync(
  sessionId: string,
  rawPath: string
): Promise<PreviewFileTarget> {
  const resourceUri = sessionResourceUriForPath(sessionId, rawPath)
  if (resourceUri) {
    const { getDesktopResourceGateway } = await import('./resourceWiring')
    const gateway = getDesktopResourceGateway(sessionId)
    const parsed = gateway.parse(resourceUri)
    const localPath =
      parsed && gateway.resolveLocalPath ? await gateway.resolveLocalPath(parsed) : null
    if (!localPath) throw new Error(`Resource has no local file path: ${resourceUri}`)
    return { kind: 'local', absolutePath: localPath }
  }
  return resolvePreviewTarget(sessionId, rawPath)
}

/**
 * `media` / `download` 这类直接带绝对路径的路由：可选带 `session` 指向非宿主执行环境，否则按默认外部 execd 分流。
 */
export function resolveAbsoluteStreamTarget(
  absolutePath: string,
  sessionId?: string
): PreviewFileTarget {
  if (sessionId && sessionService.getById(sessionId)) {
    const envId = sessionRuntimeEnvId(sessionId)
    if (envId !== HOST_ENVIRONMENT_ID) {
      const abs = posixPath.isAbsolute(absolutePath)
        ? posixPath.normalize(absolutePath)
        : absolutePath
      return {
        kind: 'exec',
        absolutePath: abs,
        sessionId,
        policyPath: abs,
        getClient: async () => (await resolveSessionExecEnv(sessionId)).client
      }
    }
  }
  if (isExternalDefaultExecd()) {
    return {
      kind: 'exec',
      absolutePath,
      sessionId: sessionId ?? '',
      policyPath: absolutePath,
      getClient: getDefaultExecClient
    }
  }
  return { kind: 'local', absolutePath }
}

/**
 * 预览资源的绝对路径（兼容包装）：与 `resolvePreviewTarget` 同一解析口径，不暴露分流细节。
 */
export function resolvePreviewFilePath(sessionId: string, rawPath: string): string {
  return resolvePreviewTarget(sessionId, rawPath).absolutePath
}

/** 读过的库文件（两份、各两三百 KB，随包只读 —— 进程内缓存一次就够） */
const sandboxLibCache = new Map<string, Buffer>()

/** 这个名字是不是沙箱库白名单里的库（`Object.hasOwn`：原型链上的名字不算） */
export function isSandboxLibName(name: string): boolean {
  return Object.hasOwn(SANDBOX_LIBS, name)
}

/**
 * 按名字取沙箱库的字节：不在白名单 → undefined（不碰磁盘）；读失败 → 抛（不缓存失败，下次再读）
 */
export async function readSandboxLib(name: string): Promise<Buffer | undefined> {
  const lib = isSandboxLibName(name) ? SANDBOX_LIBS[name] : undefined
  if (!lib) return undefined
  let body = sandboxLibCache.get(lib.file)
  if (!body) {
    body = await readFile(join(getSandboxLibsDir(), lib.file))
    sandboxLibCache.set(lib.file, body)
  }
  return body
}
