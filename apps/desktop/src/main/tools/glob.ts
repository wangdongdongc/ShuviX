/**
 * glob 工具 — 文件模式匹配
 * 基于 @vscode/ripgrep 按 glob 模式查找文件，按修改时间降序排序
 */

import { stat } from 'fs/promises'
import { resolve, relative } from 'path'
import { statSync } from 'fs'
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema'
import { BaseTool, callOwnerOf, type ToolCallScope } from '@shuvix/agent-runtime'
import {
  resolveProjectConfig,
  assertReadAllowed,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import type { ToolResult } from '@shuvix/agent-runtime'
import type { GlobToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import { resolveToCwd } from '../utils/toolUtils/pathUtils'
import { rgFilesList } from '../utils/toolUtils/ripgrep'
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
    signal?: AbortSignal
  ): Promise<ToolResult<GlobToolDetails>> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    const config = resolveProjectConfig(this.ctx.sessionId)
    const searchPath = params.path
      ? resolve(config.workingDirectory, resolveToCwd(params.path, config.workingDirectory))
      : config.workingDirectory

    log.info(`glob "${params.pattern}" in ${searchPath}`)

    // 验证目录存在
    let dirStat
    try {
      dirStat = await stat(searchPath)
    } catch {
      throw new Error(`Path not found: ${searchPath}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`${searchPath} is not a directory`)
    }

    // 使用 ripgrep 列举匹配文件
    const { files, truncated } = await rgFilesList({
      cwd: searchPath,
      glob: [params.pattern],
      limit: LIMIT,
      signal
    })

    if (files.length === 0) {
      return {
        content: [{ type: 'text' as const, text: 'No files found' }],
        details: { type: 'glob', count: 0, truncated: false },
        structuredOutput: { files: [], truncated: false }
      }
    }

    // 获取 mtime 并按修改时间降序排序
    const filesWithMtime = files.map((f) => {
      const fullPath = resolve(searchPath, f)
      let mtime = 0
      try {
        mtime = statSync(fullPath).mtime.getTime()
      } catch {
        /* 忽略 */
      }
      return { path: f, mtime }
    })
    filesWithMtime.sort((a, b) => b.mtime - a.mtime)

    // 转为相对于工作目录的路径
    const matchedFiles = filesWithMtime.map((f) => {
      const absPath = resolve(searchPath, f.path)
      return relative(config.workingDirectory, absPath)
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
  presentation: {
    icon: 'FileSearch2'
  },
  describe: () => ({ description: GLOB_DESCRIPTION, parameters: GlobParamsSchema })
})
