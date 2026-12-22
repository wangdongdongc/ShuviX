/**
 * glob 工具 — 文件模式匹配
 * 经 shuvix-execd (`fs.list_files`) 按 glob 模式查找文件，按修改时间降序排序
 */

import { resolve, relative, posix as posixPath } from 'path'
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema'
import { BaseTool, callOwnerOf, type ToolCallScope } from '@shuvix/agent-runtime'
import {
  resolveProjectConfig,
  assertReadAllowed,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import { resolveToolExecEnv as resolveSessionExecEnv } from './toolExecEnv'
import type { ToolResult } from '@shuvix/agent-runtime'
import type { GlobToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import { resolveToCwd } from '../utils/toolUtils/pathUtils'
import { rgFilesList } from '../utils/toolUtils/ripgrep'
import {
  enforceDesktopResourceRead,
  isShuvixUri,
  listResourceFilesRecursive,
  matchSimpleGlob,
  parseDesktopResourceOrThrow
} from './resourceToolHelpers'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import { t } from '../i18n'
import { createLogger } from '../logger'
const log = createLogger('Tool:glob')

/** 最大返回文件数 */
const LIMIT = 100

const GlobParamsSchema = obj({
  pattern: str({
    description:
      'The glob pattern to match files against (e.g. "**/*.ts", "src/**/*.{js,jsx}", "*.json")'
  }),
  path: opt(
    str({
      description: 'The directory to search in (optional, defaults to current working directory)'
    })
  )
})

const GlobOutputSchema = obj({
  files: arr(str(), {
    description:
      'Matched file paths relative to the working directory, most recently modified first'
  }),
  truncated: bool({ description: 'True when matches hit the result cap' })
})

const GLOB_DESCRIPTION =
  'Find files by name or path pattern. Returns paths, most recently modified first; .gitignore is respected. To search file contents, use `grep`.'

/** glob 工具 */
export class GlobTool extends BaseTool<typeof GlobParamsSchema> {
  readonly name = 'glob'
  readonly label = t('tool.globLabel')
  readonly description = GLOB_DESCRIPTION
  readonly parameters = GlobParamsSchema
  readonly structuredOutputSchema = GlobOutputSchema
  readonly outputStrategy = 'keep-start' as const
  // 只读：中断后恢复时重跑一遍无害（durable replay）
  readonly replay = 'safe' as const

  constructor(private ctx: ToolContext) {
    super()
  }

  async preExecute(): Promise<void> {
    /* no-op */
  }

  protected async securityCheck(
    toolCallId: string,
    params: { pattern: string; path?: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<void> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    if (!params.pattern) {
      throw new Error('pattern is required')
    }

    if (params.path && isShuvixUri(params.path)) {
      await enforceDesktopResourceRead(this.ctx, params.path, {
        toolCallId,
        toolName: 'glob',
        signal,
        call
      })
      return
    }

    const config = resolveProjectConfig(this.ctx.sessionId)
    const searchPath = params.path
      ? resolve(config.workingDirectory, resolveToCwd(params.path, config.workingDirectory))
      : config.workingDirectory

    // 询问守卫：走统一评估 —— 内置策略只对家目录里会话目录以外的读询问（ask-on-external-path，
    // 「允许并记住」过的路径不问）；命中则挂起等待用户回答
    await assertReadAllowed(
      this.ctx,
      config,
      toolCallId,
      'glob',
      searchPath,
      params.path,
      callOwnerOf(call)
    )
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { pattern: string; path?: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult<GlobToolDetails>> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    if (params.path && isShuvixUri(params.path)) {
      const { gateway, parsed } = parseDesktopResourceOrThrow(this.ctx.sessionId, params.path)
      const st = await gateway.stat(parsed, call)
      if (!st) throw new Error(`Resource not found: ${parsed.uri}`)
      if (!st.isDirectory) throw new Error(`${parsed.uri} is not a directory`)
      const { files: allFiles, truncated } = await listResourceFilesRecursive(
        gateway,
        parsed,
        LIMIT * 4,
        call
      )
      const base = parsed.uri.replace(/\/+$/, '')
      const matched = allFiles
        .filter((f) => matchSimpleGlob(params.pattern, f))
        .slice(0, LIMIT)
        .map((f) => `${base}/${f}`)
      if (matched.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'No files found' }],
          details: { type: 'glob', count: 0, truncated: false },
          structuredOutput: { files: [], truncated: false }
        }
      }
      const outputLines = [...matched]
      if (truncated || matched.length >= LIMIT) {
        outputLines.push('')
        outputLines.push(
          `(Results truncated: showing first ${LIMIT} results. Use a more specific path or pattern.)`
        )
      }
      return {
        content: [{ type: 'text' as const, text: outputLines.join('\n') }],
        details: {
          type: 'glob',
          count: matched.length,
          truncated: truncated || matched.length >= LIMIT
        },
        structuredOutput: { files: matched, truncated: truncated || matched.length >= LIMIT }
      }
    }

    const config = resolveProjectConfig(this.ctx.sessionId)
    const execEnv = await resolveSessionExecEnv(this.ctx.sessionId)
    const baseCwd = execEnv.isRemote ? (execEnv.remoteCwd ?? '/home/user') : config.workingDirectory
    const searchPath = params.path
      ? execEnv.isRemote
        ? posixPath.resolve(baseCwd, params.path)
        : resolve(baseCwd, resolveToCwd(params.path, baseCwd))
      : baseCwd

    log.info(`glob "${params.pattern}" in ${searchPath}`)

    // 经统一执行单元验证目录存在
    const dirStat = await execEnv.client.stat(searchPath)
    if (!dirStat.exists) {
      throw new Error(`Path not found: ${searchPath}`)
    }
    if (!dirStat.is_dir) {
      throw new Error(`${searchPath} is not a directory`)
    }

    // 经 shuvix-execd 列举匹配文件并按 mtime 降序排序
    const { files, truncated } = await rgFilesList({
      cwd: searchPath,
      glob: [params.pattern],
      limit: LIMIT,
      sortByMtime: true,
      signal,
      client: execEnv.client,
      isRemote: execEnv.isRemote
    })

    if (files.length === 0) {
      return {
        content: [{ type: 'text' as const, text: 'No files found' }],
        details: { type: 'glob', count: 0, truncated: false },
        structuredOutput: { files: [], truncated: false }
      }
    }

    // 转为相对于工作目录的路径
    const matchedFiles = files.map((f) => {
      if (execEnv.isRemote) {
        const absPath = posixPath.resolve(searchPath, f)
        return posixPath.relative(baseCwd, absPath)
      }
      const absPath = resolve(searchPath, f)
      return relative(baseCwd, absPath)
    })
    const outputLines = [...matchedFiles]

    if (truncated) {
      outputLines.push('')
      outputLines.push(
        `(Results truncated: showing first ${LIMIT} results. Use a more specific path or pattern.)`
      )
    }

    // 输出长度的截断/落盘统一由 wrapToolOutput 在构建工具时处理
    return {
      content: [{ type: 'text' as const, text: outputLines.join('\n') }],
      details: {
        type: 'glob',
        count: files.length,
        truncated
      },
      structuredOutput: {
        files: matchedFiles.map((f) => f.split('\\').join('/')),
        truncated
      }
    }
  }
}

import { registerBuiltinTool } from '../services/toolRegistry'
registerBuiltinTool({
  name: 'glob',
  group: 'ripgrep',
  execution: 'runtime',
  getLabel: () => t('tool.globLabel'),
  getHint: () => t('tool.globHint'),
  factory: (ctx) => new GlobTool(ctx),
  presentation: BUILTIN_TOOL_PRESENTATIONS.glob.presentation,
  describe: () => ({ description: GLOB_DESCRIPTION, parameters: GlobParamsSchema })
})
