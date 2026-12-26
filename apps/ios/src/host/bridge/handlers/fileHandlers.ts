/**
 * 文件树扫描与笔记本/工作区读写处理器（读写路由全部委托 `noteRouter.ts`）。
 */
import { resolvePosixPath } from '@shuvix/agent-runtime'
import type { MobileHostContext } from '../hostContext'
import { readMobileFile, writeMobileFile } from '../noteRouter'
import type { TypedIosHandlers } from '../types'

type FileHandlers = Pick<TypedIosHandlers, 'files'>

export function createFileHandlers(ctx: MobileHostContext): FileHandlers {
  return {
    files: {
      scan: async (params) => {
        const root = params?.sessionId
          ? ctx.workspaceDirForSession(params.sessionId)
          : ctx.workspacePaths.projectsPath
        try {
          const client = await ctx.getHostExecClient()
          const listed = await client.listFiles({
            cwd: root,
            include_hidden: true,
            limit: 20000
          })
          return {
            paths: listed.files.map((f) => f.path),
            truncated: listed.truncated,
            root
          }
        } catch {
          return { paths: [], truncated: false, root }
        }
      },
      scanDir: async (params) => {
        const root = params?.sessionId
          ? ctx.workspaceDirForSession(params.sessionId)
          : ctx.workspacePaths.projectsPath
        try {
          const client = await ctx.getHostExecClient()
          const target = params.dir ? resolvePosixPath(root, params.dir) : root
          const entries = await client.readdir(target)
          const files: string[] = []
          const dirs: string[] = []
          for (const e of entries) {
            if (e.is_dir) dirs.push(e.name)
            else files.push(e.name)
          }
          return { files, dirs, root }
        } catch {
          return { files: [], dirs: [], root }
        }
      },
      watch: () => undefined,
      unwatch: () => undefined,
      read: (params) => readMobileFile(ctx.noteRouterDeps(), params),
      write: (params) => writeMobileFile(ctx.noteRouterDeps(), params)
    }
  }
}
