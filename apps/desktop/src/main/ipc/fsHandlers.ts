import { mkdirSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, posix as posixPath, resolve } from 'path'
import { isSafeWorkspaceId } from '@shuvix/chat-protocol/sessionWorkspace'
import { defineHandler } from './registry'
import {
  listDirectories,
  listDirectoriesViaExecClient,
  resolveListingPath
} from '../services/directoryListing'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { networkPathVerdict } from '../frontend/network/pathGate'
import type {
  CreateDirectoryParams,
  CreateDirectoryResult,
  ListDirectoriesParams
} from '../../shared/serverFs'
import { entryFilePath, getUserKnowledgeRoot, locateBundle } from '../services/knowledge'
import { getFixedWorkspaceRoot } from '../utils/headless'
import {
  getDefaultAgentsDir,
  getDefaultBotsDir,
  getDefaultHooksDir,
  getDefaultPoliciesDir
} from '../utils/paths'

/** `fs:locateFolder` 认得的文件夹（与各自「在文件管理器中打开」的那条通道打开的是同一个目录） */
const FOLDER_OF: Readonly<Record<string, () => string>> = {
  /** subAgent:openFolder */
  agents: getDefaultAgentsDir,
  /** policy:openFolder */
  policies: getDefaultPoliciesDir,
  /** hook:openFolder */
  hooks: getDefaultHooksDir,
  /** bot:openFolder */
  bots: getDefaultBotsDir,
  /** knowledge:openFolder */
  knowledge: getUserKnowledgeRoot
}

/**
 * 服务端文件系统的两条只读通道（server mode phase D）—— 浏览器里的 web 客户端拿它们代替只有桌面才有的那几样：
 *
 *  - `fs:listDirectories({path?, showHidden?})`：页面里的目录浏览器一层一层地问（代替原生的「选择文件夹」框）；
 *  - `fs:locateFolder({kind, path?})`：「在文件管理器中打开」那几条通道打开的是哪个目录 / 文件（web 客户端把
 *    路径显示出来、给一个复制按钮，代替在这台电脑上打开 Finder）。与桌面那几条一样，目录不在就先建好；
 *    `knowledgeEntry` 是条目文件（落不进任何知识库 → `path: null`，与 `knowledge:revealFile` 同口径）。
 *
 * 桌面窗口也能调（没有什么只属于浏览器的）；宿主不限路径（用户裁决）—— 网络客户端列的目录另过安全策略的
 * path 点位（`fs` + `listDirectories`）。
 */
export function registerFsHandlers(): void {
  // 网络客户端列的目录另过安全策略的 path 点位（读；宿主本身不限路径；桌面窗口不判）。
  // 若配置了固定工作区根目录（SHUVIX_WORKSPACE_DIR），严格限定仅列该根下的直接子目录（与 iOS fixed-root 一致）。
  defineHandler('fs:listDirectories', async (ctx, params?: ListDirectoriesParams) => {
    if (isExternalDefaultExecd()) {
      let client
      try {
        client = await getDefaultExecClient()
      } catch {
        const fallback = getFixedWorkspaceRoot() || '/'
        return { path: fallback, parent: null, home: fallback, entries: [], error: 'ECONNREFUSED' }
      }
      const fixedRoot = getFixedWorkspaceRoot() || client.info?.workspace_root?.trim() || undefined
      if (fixedRoot) {
        const normRoot = posixPath.resolve('/', fixedRoot)
        const verdict = networkPathVerdict(ctx, 'read', () => normRoot, {
          name: 'fs',
          operation: 'listDirectories'
        })
        if (verdict && !verdict.allowed) {
          return { path: normRoot, parent: null, home: normRoot, entries: [], error: 'EACCES' }
        }
        await client.mkdir(normRoot, { recursive: true }).catch(() => undefined)
        const listing = await listDirectoriesViaExecClient(
          client,
          { path: normRoot, showHidden: params?.showHidden === true },
          normRoot
        )
        return { ...listing, parent: null, home: normRoot }
      }
      const remoteHome = client.info?.home_dir?.trim() || '/'
      const targetPath = (() => {
        const raw = typeof params?.path === 'string' ? params.path.trim() : ''
        if (!raw || raw === '~') return remoteHome
        if (raw.startsWith('~/')) return posixPath.resolve(remoteHome, raw.slice(2))
        return posixPath.isAbsolute(raw)
          ? posixPath.resolve(raw)
          : posixPath.resolve(remoteHome, raw)
      })()
      const verdict = networkPathVerdict(ctx, 'read', () => targetPath, {
        name: 'fs',
        operation: 'listDirectories'
      })
      if (verdict && !verdict.allowed) {
        const parent = posixPath.dirname(targetPath)
        return {
          path: targetPath,
          parent: parent === targetPath ? null : parent,
          home: remoteHome,
          entries: [],
          error: 'EACCES'
        }
      }
      return await listDirectoriesViaExecClient(client, params, remoteHome)
    }

    const fixedRoot = getFixedWorkspaceRoot()
    if (fixedRoot) {
      const verdict = networkPathVerdict(ctx, 'read', () => fixedRoot, {
        name: 'fs',
        operation: 'listDirectories'
      })
      if (verdict && !verdict.allowed) {
        return {
          path: fixedRoot,
          parent: null,
          home: fixedRoot,
          entries: [],
          error: 'EACCES'
        }
      }
      try {
        mkdirSync(fixedRoot, { recursive: true })
      } catch {
        /* 无法创建时由 listDirectories 返回具体错误码 */
      }
      const listing = await listDirectories(
        { path: fixedRoot, showHidden: params?.showHidden === true },
        fixedRoot
      )
      return { ...listing, parent: null, home: fixedRoot }
    }
    const verdict = networkPathVerdict(
      ctx,
      'read',
      () => resolveListingPath(params?.path, homedir()),
      {
        name: 'fs',
        operation: 'listDirectories'
      }
    )
    if (verdict && !verdict.allowed) {
      const path = resolveListingPath(params?.path, homedir())
      const parent = dirname(path)
      return {
        path,
        parent: parent === path ? null : parent,
        home: homedir(),
        entries: [],
        error: 'EACCES'
      }
    }
    return listDirectories(params)
  })

  defineHandler(
    'fs:createDirectory',
    async (ctx, params: CreateDirectoryParams): Promise<CreateDirectoryResult> => {
      const name = typeof params?.name === 'string' ? params.name.trim() : ''
      if (!isSafeWorkspaceId(name) || name.includes('\0')) {
        return { ok: false, error: 'EINVAL' }
      }

      if (isExternalDefaultExecd()) {
        let client
        try {
          client = await getDefaultExecClient()
        } catch {
          return { ok: false, error: 'ECONNREFUSED' }
        }
        const fixedRootRaw =
          getFixedWorkspaceRoot() || client.info?.workspace_root?.trim() || undefined
        let parent: string
        if (fixedRootRaw) {
          const fixedRoot = posixPath.resolve('/', fixedRootRaw)
          if (name.startsWith('.')) {
            return { ok: false, error: 'EINVAL' }
          }
          const requestedParent =
            typeof params?.parentPath === 'string' ? params.parentPath.trim() : ''
          if (requestedParent && posixPath.resolve('/', requestedParent) !== fixedRoot) {
            return { ok: false, error: 'EACCES' }
          }
          try {
            await client.mkdir(fixedRoot, { recursive: true })
          } catch (err) {
            const code = (err as { code?: unknown } | null)?.code
            return { ok: false, error: typeof code === 'string' ? code : 'EIO' }
          }
          parent = fixedRoot
        } else {
          const remoteHome = client.info?.home_dir?.trim() || '/'
          const rawParent = typeof params?.parentPath === 'string' ? params.parentPath.trim() : ''
          parent =
            !rawParent || rawParent === '~'
              ? remoteHome
              : rawParent.startsWith('~/')
                ? posixPath.resolve(remoteHome, rawParent.slice(2))
                : posixPath.isAbsolute(rawParent)
                  ? posixPath.resolve(rawParent)
                  : posixPath.resolve(remoteHome, rawParent)
        }
        const target = posixPath.join(parent, name)
        const verdict = networkPathVerdict(ctx, 'write', () => target, {
          name: 'fs',
          operation: 'createDirectory'
        })
        if (verdict && !verdict.allowed) {
          return { ok: false, error: 'EACCES' }
        }
        try {
          const existing = await client.stat(target)
          if (existing.exists) return { ok: false, error: 'EEXIST' }
          await client.mkdir(target, { recursive: false })
          return { ok: true, path: target }
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code
          return { ok: false, error: typeof code === 'string' ? code : 'EIO' }
        }
      }

      const fixedRoot = getFixedWorkspaceRoot()
      let parent: string
      if (fixedRoot) {
        if (name.startsWith('.')) {
          return { ok: false, error: 'EINVAL' }
        }
        const requestedParent =
          typeof params?.parentPath === 'string' ? params.parentPath.trim() : ''
        if (requestedParent && resolve(requestedParent) !== fixedRoot) {
          return { ok: false, error: 'EACCES' }
        }
        try {
          mkdirSync(fixedRoot, { recursive: true })
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code
          return { ok: false, error: typeof code === 'string' ? code : 'EIO' }
        }
        parent = fixedRoot
      } else {
        parent = resolveListingPath(params?.parentPath, homedir())
      }
      const target = join(parent, name)
      const verdict = networkPathVerdict(ctx, 'write', () => target, {
        name: 'fs',
        operation: 'createDirectory'
      })
      if (verdict && !verdict.allowed) {
        return { ok: false, error: 'EACCES' }
      }
      try {
        mkdirSync(target, { recursive: false })
        return { ok: true, path: target }
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code
        return { ok: false, error: typeof code === 'string' ? code : 'EIO' }
      }
    }
  )

  defineHandler(
    'fs:locateFolder',
    (_ctx, params: { kind: string; path?: string }): { path: string | null } => {
      const kind = params?.kind
      if (kind === 'knowledgeEntry') {
        const abs = typeof params.path === 'string' && params.path ? entryFilePath(params.path) : ''
        return { path: abs && locateBundle(abs) ? abs : null }
      }
      const folder =
        typeof kind === 'string' && Object.hasOwn(FOLDER_OF, kind) ? FOLDER_OF[kind] : undefined
      if (folder === undefined) return { path: null }
      const dir = folder()
      mkdirSync(dir, { recursive: true })
      return { path: dir }
    }
  )
}
