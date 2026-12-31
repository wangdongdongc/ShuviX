/**
 * 网络服务的文件路由（server mode phase D，docs/server/phase-d-web-fallbacks.md §D1）—— 浏览器里的 web 客户端
 * 用它们代替桌面的自定义协议（路由表见 `shared/networkRoutes.ts`）：
 *
 *  - `GET /files/media?path=<绝对路径>`            流式回文件，按扩展名给 MIME，支持 Range（≈ `shuvix-media://`）；
 *  - `GET /files/preview?session=<id>&path=<路径>` 同上，路径按会话解析（≈ `shuvix-preview://`，同一份
 *    `resolvePreviewFilePath`）；
 *  - `GET /files/download?path=<绝对路径>`         同上，外加 `Content-Disposition: attachment`（导出后的下载）；
 *  - `GET /sessions/shown-image?session=<id>&file=<名字>` 会话里摆给用户看的图的快照（只认快照文件名，归 `sessions`
 *    scope、不过 path 点位）；
 *  - `GET /lib/<名字>`                             沙箱库（≈ `shuvix-lib://`，同一张白名单、同一份缓存）。
 *
 * 读法与桌面协议共用 `utils/fileResponse.ts` / `services/fileServing.ts`（MIME 表、Range 解析、路径解析、库白名单），
 * 回文件的那一段（`utils/httpFile.ts`）与 widget 服务的 `/w/<id>/fs/file` 共用。
 * 只认 GET / HEAD；文件不在 / 不是文件 → 404，没权限 → 403；Range 落在文件外 → 416（后缀范围按 RFC 读）。
 * 宿主本身**不限路径**（用户裁决）；限不限由安全策略定：media / download / preview 要读的位置过 path 点位
 * （`judgePath`，`{type:'path'}` × `read`，tool = `files` + 路由名），拒绝 → 403。
 * 三道门（对端地址、Host）与 request 点位由服务端在进到这里之前就过完了。
 *
 * 不碰 Electron：路径解析与库读取由调用方交进来（单测给假的或真的 fileServing）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, isAbsolute } from 'node:path'
import {
  NETWORK_DOWNLOAD_PATH,
  NETWORK_LIB_PREFIX,
  NETWORK_LIBRARY_FILE_PATH,
  NETWORK_MEDIA_PATH,
  NETWORK_PREVIEW_PATH,
  NETWORK_SHOWN_IMAGE_PATH
} from '../../../shared/networkRoutes'
import {
  plainResponse as plain,
  sendExecFileResponse,
  sendFileResponse as sendFile
} from '../../utils/httpFile'
import type { GateVerdict } from '@shuvix/agent-runtime'
import type { ExecClient } from '@shuvix/exec-client'

/**
 * 一条文件路由（`shown`：会话里摆给用户看的图，归 `sessions` scope，见 policyGate 的 requestFactsOf；
 * `library`：文件库里的一件，归 `files`）
 */
export type FileRoute = 'media' | 'preview' | 'download' | 'lib' | 'shown' | 'library'

/**
 * 流式路由的目标归属（结构化类型，避免 frontend → services 的运行时依赖）：
 * `local` 走控制面 `node:fs`，`exec` 经 `getClient()` 拿执行面 ExecClient 走 `fs.read_stream`。
 */
export type PreviewRouteTarget =
  | { kind: 'local'; absolutePath: string }
  | {
      kind: 'exec'
      absolutePath: string
      policyPath: string
      getClient: () => Promise<ExecClient>
    }

export interface FileRouteDeps {
  /** 预览资源的路径解析（相对路径按会话的工作目录）；解析不了可以抛 */
  readonly resolvePreviewPath: (sessionId: string, path: string) => string
  /** 带执行面分流的预览目标解析（提供时优先于 resolvePreviewPath，支持执行面流式透传与异步资源解析） */
  readonly resolvePreviewTarget?: (
    sessionId: string,
    path: string
  ) => PreviewRouteTarget | Promise<PreviewRouteTarget>
  /** 带执行面分流的绝对路径目标解析（media / download；可选 sessionId 指向非宿主执行环境） */
  readonly resolveStreamTarget?: (absolutePath: string, sessionId?: string) => PreviewRouteTarget
  /** 沙箱库的字节：不在白名单 → undefined；读失败可以抛 */
  readonly readSandboxLib: (name: string) => Promise<Buffer | undefined>
  /**
   * 会话里一张图的快照 → 绝对路径；会话 id 或文件名形状不对 → undefined（404）。不给 → 这条路由 404。
   * 不过 path 点位：快照是会话内容，能读这个会话的设备就能看图（用户裁决，docs/show-image-design.md §4.4）
   */
  readonly resolveShownImage?: (sessionId: string, file: string) => string | undefined
  /**
   * 文件库里一件的当前版本 → 绝对路径；不存在、在回收站里 → undefined（404）。不给 → 这条路由 404。
   * 不过 path 点位：库目录不在任何权限表里，按 id 找（同 `resolveShownImage`）
   */
  readonly resolveLibraryFile?: (itemId: string) => string | undefined
  /** 这件是不是留在原位置的文件（`storage: 'linked'`）—— 是的话它的路径照普通文件过 path 点位 */
  readonly isLibraryFileExternal?: (itemId: string) => boolean
  /** path 点位（服务端按这个请求的事实绑好的；不给 → 不判）。`path` 是要读的绝对路径 */
  readonly judgePath?: (path: string, route: FileRoute) => GateVerdict
  /** 拒绝时的 403 正文（缺省：规则的话） */
  readonly deniedText?: (verdict: GateVerdict) => string
  readonly logger?: { warn(message: string): void }
}

/** 过 path 点位：放行 → true；拒绝 → 已经回了 403，false */
function admitPath(
  res: ServerResponse,
  deps: FileRouteDeps,
  path: string,
  route: FileRoute
): boolean {
  const verdict = deps.judgePath?.(path, route)
  if (!verdict || verdict.allowed) return true
  plain(
    res,
    403,
    deps.deniedText?.(verdict) ?? `${verdict.message ?? 'Refused by a security policy.'}\n`
  )
  return false
}

/** 按目标归属分派：local 走 node:fs 流式，exec 走 execClient fs.read_stream 透传 */
async function sendTarget(
  req: IncomingMessage,
  res: ServerResponse,
  target: PreviewRouteTarget,
  extraHeaders?: Record<string, string>
): Promise<void> {
  if (target.kind === 'local') return sendFile(req, res, target.absolutePath, extraHeaders)
  const client = await target.getClient()
  return sendExecFileResponse(req, res, client, target.absolutePath, extraHeaders)
}

/** 路径（不含查询串）→ 文件路由；不是文件路由 → undefined */
export function fileRouteOf(pathname: string): FileRoute | undefined {
  if (pathname === NETWORK_MEDIA_PATH) return 'media'
  if (pathname === NETWORK_PREVIEW_PATH) return 'preview'
  if (pathname === NETWORK_DOWNLOAD_PATH) return 'download'
  if (pathname === NETWORK_SHOWN_IMAGE_PATH) return 'shown'
  if (pathname === NETWORK_LIBRARY_FILE_PATH) return 'library'
  if (pathname.startsWith(NETWORK_LIB_PREFIX)) return 'lib'
  return undefined
}

/**
 * `Content-Disposition: attachment` 的值：ASCII 的回落名（非 ASCII、引号、反斜杠换成 `_`）加 RFC 5987 的
 * `filename*`（原名的 UTF-8 百分号编码）
 */
export function attachmentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download'
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/** 查询参数里的一个绝对路径（没有 / 不是绝对路径 / 带 NUL → undefined） */
function absolutePathParam(url: URL): string | undefined {
  const path = url.searchParams.get('path')
  if (!path || path.includes('\0') || !isAbsolute(path)) return undefined
  return path
}

/**
 * 回一次文件路由的请求。`url` 是解析过的请求地址（服务端拿 `req.url` 建的）。从不拒绝：出错回 500
 */
export async function serveFileRoute(
  route: FileRoute,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: FileRouteDeps
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    plain(res, 405, 'Method not allowed.')
    return
  }
  try {
    switch (route) {
      case 'media':
      case 'download': {
        const path = absolutePathParam(url)
        if (path === undefined) return plain(res, 400, 'Bad request.')
        const sessionParam = url.searchParams.get('session') ?? undefined
        // 调用方显式声明 local=1（仅 download）：文件在控制面本机磁盘（如导出暂存 zip），不委派给 execd
        const forceLocal = route === 'download' && url.searchParams.get('local') === '1'
        const target: PreviewRouteTarget = forceLocal
          ? { kind: 'local', absolutePath: path }
          : (deps.resolveStreamTarget?.(path, sessionParam) ?? {
              kind: 'local',
              absolutePath: path
            })
        const policyPath = target.kind === 'exec' ? target.policyPath : target.absolutePath
        if (!admitPath(res, deps, policyPath, route)) return
        const extra =
          route === 'download'
            ? {
                'Content-Disposition': attachmentDisposition(basename(target.absolutePath)),
                'Cache-Control': 'no-store'
              }
            : undefined
        return await sendTarget(req, res, target, extra)
      }
      case 'preview': {
        const sessionId = url.searchParams.get('session')
        const rawPath = url.searchParams.get('path')
        if (!sessionId || !rawPath || rawPath.includes('\0')) {
          return plain(res, 400, 'Bad request.')
        }
        let target: PreviewRouteTarget
        try {
          target = (await deps.resolvePreviewTarget?.(sessionId, rawPath)) ?? {
            kind: 'local',
            absolutePath: deps.resolvePreviewPath(sessionId, rawPath)
          }
        } catch {
          return plain(res, 404, 'Not found.')
        }
        const policyPath = target.kind === 'exec' ? target.policyPath : target.absolutePath
        if (!admitPath(res, deps, policyPath, route)) return
        return await sendTarget(req, res, target)
      }
      case 'shown': {
        const sessionId = url.searchParams.get('session')
        const file = url.searchParams.get('file')
        if (!sessionId || !file) return plain(res, 400, 'Bad request.')
        const path = deps.resolveShownImage?.(sessionId, file)
        if (path === undefined) return plain(res, 404, 'Not found.')
        return await sendFile(req, res, path)
      }
      case 'library': {
        const id = url.searchParams.get('id')
        if (!id) return plain(res, 400, 'Bad request.')
        const path = deps.resolveLibraryFile?.(id)
        if (path === undefined) return plain(res, 404, 'Not found.')
        // 留在原位置的文件（产物、输入框里添加的文件）是本机上任意一个路径：照普通文件过 path 点位
        if (deps.isLibraryFileExternal?.(id) && !admitPath(res, deps, path, route)) return
        return await sendFile(req, res, path)
      }
      case 'lib': {
        let name: string
        try {
          name = decodeURIComponent(url.pathname.slice(NETWORK_LIB_PREFIX.length))
        } catch {
          return plain(res, 400, 'Bad request.')
        }
        const body = name.includes('/') ? undefined : await deps.readSandboxLib(name)
        if (body === undefined) return plain(res, 404, 'Not found.')
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff'
        })
        res.end(req.method === 'HEAD' ? undefined : body)
        return
      }
    }
  } catch (error) {
    deps.logger?.warn(`network: ${route} request failed: ${String(error)}`)
    plain(res, 500, 'Internal error.')
  }
}
