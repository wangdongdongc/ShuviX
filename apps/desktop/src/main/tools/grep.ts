/**
 * grep 工具 — 正则内容搜索
 * 基于 @vscode/ripgrep 搜索文件内容，返回匹配的文件路径+行号+行内容
 */

import { stat } from 'fs/promises'
import { resolve, relative, dirname, basename } from 'path'
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema'
import { BaseTool, callOwnerOf, type ToolCallScope } from '@shuvix/agent-runtime'
import {
  resolveProjectConfig,
  assertReadAllowed,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import type { ToolResult } from '@shuvix/agent-runtime'
import type { GrepToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import { resolveToCwd } from '../utils/toolUtils/pathUtils'
import { rgSearch, RgUsageError } from '../utils/toolUtils/ripgrep'
import { t } from '../i18n'
import { createLogger } from '../logger'
const log = createLogger('Tool:grep')

/** 单行最大显示字符数 */
const MAX_LINE_LENGTH = 2000

/** 最大返回匹配数 */
const LIMIT = 100

const GrepParamsSchema = obj({
  pattern: str({
    description:
      'The regex pattern to search for in file contents (e.g. "function\\s+\\w+", "TODO|FIXME")'
  }),
  path: opt(
    str({
      description:
        'The directory or single file to search in (optional, defaults to current working directory)'
    })
  ),
  include: opt(str({ description: 'File glob pattern to filter (e.g. "*.ts", "*.{js,jsx}")' }))
})

/** rg 拒绝执行时交给模型的话：rg 自己的说明原样附上；是正则写错时再说怎么转义 */
export function searchRejectedMessage(rgMessage: string): string {
  const hint = /regex parse error/i.test(rgMessage)
    ? '\n`pattern` is a regular expression: escape ( ) [ ] { } . * + ? | ^ $ \\ to match them literally (for example `recordRead\\(`).'
    : ''
  return `The search was not run — ripgrep rejected it:\n${rgMessage}${hint}`
}

const GrepOutputSchema = obj({
  matches: arr(
    obj({
      file: str({ description: 'File path relative to the working directory' }),
      line: num({ description: '1-based line number' }),
      text: str({ description: 'Matched line text (clipped to 2000 characters)' })
    })
  ),
  truncated: bool({ description: 'True when matches hit the result cap' })
})

const GREP_DESCRIPTION =
  'Search file contents by regex. Returns file paths, line numbers and line text; .gitignore is respected. To find files by name, use `glob`.'

/** Grep 工具类 */
export class GrepTool extends BaseTool<typeof GrepParamsSchema> {
  readonly name = 'grep'
  readonly label = t('tool.grepLabel')
  readonly description = GREP_DESCRIPTION
  readonly parameters = GrepParamsSchema
  readonly structuredOutputSchema = GrepOutputSchema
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
    params: { pattern: string; path?: string; include?: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<void> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    if (!params.pattern) {
      throw new Error('pattern is required')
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
      'grep',
      searchPath,
      params.path,
      callOwnerOf(call)
    )
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { pattern: string; path?: string; include?: string },
    signal?: AbortSignal
  ): Promise<ToolResult<GrepToolDetails>> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    const config = resolveProjectConfig(this.ctx.sessionId)
    const searchPath = params.path
      ? resolve(config.workingDirectory, resolveToCwd(params.path, config.workingDirectory))
      : config.workingDirectory

    log.info(`grep "${params.pattern}" in ${searchPath}`)

    // 验证路径存在
    let pathStat
    try {
      pathStat = await stat(searchPath)
    } catch {
      throw new Error(`Path not found: ${searchPath}`)
    }

    // 兼容目录与单个文件：文件时以其父目录为 cwd、文件名为搜索目标
    const isFile = pathStat.isFile()
    const searchCwd = isFile ? dirname(searchPath) : searchPath
    const target = isFile ? basename(searchPath) : undefined

    // 使用 ripgrep 搜索。rg 拒绝执行（正则 / glob 写错）要作为错误交回 —— 当成「没有匹配」，
    // 模型会据此断言「没有调用者」
    let found: Awaited<ReturnType<typeof rgSearch>>
    try {
      found = await rgSearch({
        cwd: searchCwd,
        target,
        pattern: params.pattern,
        include: params.include,
        limit: LIMIT,
        signal
      })
    } catch (err) {
      if (err instanceof RgUsageError) throw new Error(searchRejectedMessage(err.message))
      throw err
    }
    const { matches, truncated } = found

    if (matches.length === 0) {
      return {
        content: [{ type: 'text' as const, text: 'No matches found' }],
        details: { type: 'grep', matches: 0, truncated: false },
        structuredOutput: { matches: [], truncated: false }
      }
    }

    // 格式化输出：按文件分组
    const outputLines: string[] = [
      `Found ${matches.length} matches${truncated ? ` (showing first ${LIMIT})` : ''}`
    ]
    const structuredMatches: Array<{ file: string; line: number; text: string }> = []

    let currentFile = ''
    for (const match of matches) {
      // 转为相对于工作目录的路径
      const absPath = resolve(searchCwd, match.path)
      const relPath = relative(config.workingDirectory, absPath)

      if (currentFile !== relPath) {
        if (currentFile !== '') outputLines.push('')
        currentFile = relPath
        outputLines.push(`${relPath}:`)
      }

      const lineText =
        match.lineText.length > MAX_LINE_LENGTH
          ? match.lineText.substring(0, MAX_LINE_LENGTH) + '...'
          : match.lineText
      outputLines.push(`  Line ${match.lineNum}: ${lineText}`)
      structuredMatches.push({
        file: relPath.split('\\').join('/'),
        line: match.lineNum,
        text: lineText
      })
    }

    if (truncated) {
      outputLines.push('')
      outputLines.push(
        `(Results truncated: showing first ${LIMIT} matches. Use a more specific pattern or path.)`
      )
    }

    // 输出长度的截断/落盘统一由 wrapToolOutput 在构建工具时处理
    return {
      content: [{ type: 'text' as const, text: outputLines.join('\n') }],
      details: {
        type: 'grep',
        matches: matches.length,
        truncated
      },
      structuredOutput: {
        matches: structuredMatches,
        truncated
      }
    }
  }
}

import { registerBuiltinTool } from '../services/toolRegistry'
registerBuiltinTool({
  name: 'grep',
  group: 'ripgrep',
  execution: 'runtime',
  getLabel: () => t('tool.grepLabel'),
  getHint: () => t('tool.grepHint'),
  factory: (ctx) => new GrepTool(ctx),
  presentation: {
    icon: 'Search'
  },
  describe: () => ({ description: GREP_DESCRIPTION, parameters: GrepParamsSchema })
})
