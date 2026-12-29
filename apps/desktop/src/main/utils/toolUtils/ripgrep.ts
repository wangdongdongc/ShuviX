/**
 * 文件列举与内容搜索封装 —— 统一经 `shuvix-execd`（内置 ripgrep 同源 Rust 引擎）执行。
 * 供 ls、grep、glob、知识库扫描与文件面板共用；不再依赖 `@vscode/ripgrep`。
 */
import { SepError, type ExecClient } from '@shuvix/exec-client'
import { appContainerExcludeGlobs } from '../appContainers'
import { resolveHostExecdPath } from '../execd/execdBinary'
import { getDefaultExecClient } from '../execd/defaultExecClient'

/** 返回本机执行引擎二进制路径（兼容既有测试的二进制存在性守卫） */
export function getRgPath(): string {
  return resolveHostExecdPath()
}

/** 搜索参数/正则无效时抛出的错误（供 grep 工具向模型返回可读修正提示） */
export class RgUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RgUsageError'
  }
}

/**
 * 异步生成器：列举目录下的文件（遵循 .gitignore，排除 .git 与 macOS 沙盒容器目录）。
 */
export async function* rgFiles(input: {
  cwd: string
  glob?: string[]
  hidden?: boolean
  maxDepth?: number
  limit?: number
  signal?: AbortSignal
  client?: ExecClient
  isRemote?: boolean
}): AsyncGenerator<string> {
  const { files } = await rgFilesList(input)
  for (const f of files) {
    input.signal?.throwIfAborted()
    yield f
  }
}

/** 文件列举收集为数组（带 limit 提前截断，支持可选 sortByMtime） */
export async function rgFilesList(input: {
  cwd: string
  glob?: string[]
  hidden?: boolean
  maxDepth?: number
  limit?: number
  sortByMtime?: boolean
  signal?: AbortSignal
  client?: ExecClient
  isRemote?: boolean
}): Promise<{
  files: string[]
  filesWithMtime?: Array<{ path: string; mtimeMs: number }>
  truncated: boolean
}> {
  input.signal?.throwIfAborted()

  const client = input.client ?? (await getDefaultExecClient())
  const excludeGlobs = input.isRemote ? [] : await appContainerExcludeGlobs(input.cwd)

  try {
    const res = await client.listFiles(
      {
        cwd: input.cwd,
        ...(input.glob && input.glob.length > 0 ? { globs: input.glob } : {}),
        ...(excludeGlobs.length > 0 ? { exclude_globs: excludeGlobs } : {}),
        include_hidden: input.hidden !== false,
        ...(input.maxDepth !== undefined ? { max_depth: input.maxDepth } : {}),
        ...(input.limit !== undefined && Number.isFinite(input.limit)
          ? { limit: input.limit }
          : {}),
        ...(input.sortByMtime ? { sort_by_mtime: true } : {})
      },
      input.signal
    )
    return {
      files: res.files.map((f) => f.path),
      ...(input.sortByMtime
        ? {
            filesWithMtime: res.files.map((f) => ({
              path: f.path,
              mtimeMs: f.mtime_ms ?? 0
            }))
          }
        : {}),
      truncated: res.truncated
    }
  } catch (err) {
    if (input.signal?.aborted) {
      input.signal.throwIfAborted()
    }
    if (err instanceof SepError && err.code === 'EINVAL') {
      // 文件列举遇到写坏的 glob 不抛错，返回空列表（对齐 LS-6）
      return { files: [], truncated: false }
    }
    throw err
  }
}

/** 内容搜索结果 */
export interface RgMatch {
  path: string
  lineNum: number
  lineText: string
}

/**
 * 正则搜索文件内容，返回匹配的文件路径 + 行号 + 行内容。
 */
export async function rgSearch(input: {
  cwd: string
  pattern: string
  /** 搜索目标（相对 cwd），默认 '.' 即整个 cwd；指定文件名可只搜单个文件 */
  target?: string
  include?: string
  limit?: number
  signal?: AbortSignal
  client?: ExecClient
  isRemote?: boolean
}): Promise<{ matches: RgMatch[]; truncated: boolean }> {
  input.signal?.throwIfAborted()

  const client = input.client ?? (await getDefaultExecClient())
  const excludeGlobs = input.isRemote ? [] : await appContainerExcludeGlobs(input.cwd)

  try {
    const res = await client.grep(
      {
        cwd: input.cwd,
        ...(input.target ? { target: input.target } : {}),
        pattern: input.pattern,
        ...(input.include ? { include: input.include } : {}),
        ...(excludeGlobs.length > 0 ? { exclude_globs: excludeGlobs } : {}),
        include_hidden: true,
        max_matches: input.limit ?? 100
      },
      input.signal
    )
    return {
      matches: res.matches.map((m) => ({
        path: m.file,
        lineNum: m.line,
        lineText: m.text
      })),
      truncated: res.truncated
    }
  } catch (err) {
    if (input.signal?.aborted) {
      input.signal.throwIfAborted()
    }
    if (err instanceof SepError && (err.code === 'REGEX_INVALID' || err.code === 'EINVAL')) {
      throw new RgUsageError(err.message.slice(0, 2048))
    }
    throw err
  }
}
