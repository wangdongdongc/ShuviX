/**
 * ls 工具 — 列出目录文件树
 * 经 shuvix-execd (`fs.list_files`) 遍历文件（自动遵循 .gitignore），构建树形输出
 */

import { relative, resolve, posix as posixPath } from 'path'
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema'
import {
  resolveProjectConfig,
  assertReadAllowed,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import { resolveToolExecEnv as resolveSessionExecEnv } from './toolExecEnv'
import type { ToolResult } from '@shuvix/agent-runtime'
import type { LsToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import { BaseTool, buildTree, callOwnerOf, type ToolCallScope } from '@shuvix/agent-runtime'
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
const log = createLogger('Tool:ls')

/** 最大返回文件数 */
const LIMIT = 100

const LsParamsSchema = obj({
  path: opt(
    str({
      description: 'The directory path to list (optional, defaults to current working directory)'
    })
  ),
  ignore: opt(
    arr(str(), {
      description: 'Additional glob patterns to exclude (e.g. "*.log", "tmp/")'
    })
  )
})

const LsOutputSchema = obj({
  path: str({ description: 'Listed directory path relative to the working directory' }),
  files: arr(str(), { description: 'Sorted relative file paths using forward slashes' }),
  truncated: bool({ description: 'True when the listing hit the result cap' })
})

const LS_DESCRIPTION =
  'List the files and directories under a path as a tree; .gitignore is respected.'

/** ls 工具 */
export class ListTool extends BaseTool<typeof LsParamsSchema> {
  readonly name = 'ls'
  readonly label = t('tool.lsLabel')
  readonly description = LS_DESCRIPTION
  readonly parameters = LsParamsSchema
  readonly structuredOutputSchema = LsOutputSchema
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
    params: { path?: string; ignore?: string[] },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<void> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    if (params.path && isShuvixUri(params.path)) {
      await enforceDesktopResourceRead(this.ctx, params.path, {
        toolCallId,
        toolName: 'ls',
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
      'ls',
      searchPath,
      params.path,
      callOwnerOf(call)
    )
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { path?: string; ignore?: string[] },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult<LsToolDetails>> {
    if (signal?.aborted) throw new Error(TOOL_ABORTED)

    if (params.path && isShuvixUri(params.path)) {
      const { gateway, parsed } = parseDesktopResourceOrThrow(this.ctx.sessionId, params.path)
      const st = await gateway.stat(parsed, call)
      if (!st) throw new Error(`Resource not found: ${parsed.uri}`)
      if (!st.isDirectory) throw new Error(`${parsed.uri} is not a directory`)
      const { files: rawFiles, truncated } = await listResourceFilesRecursive(
        gateway,
        parsed,
        LIMIT,
        call
      )
      const ignore = params.ignore ?? []
      const files =
        ignore.length > 0
          ? rawFiles.filter((f) => !ignore.some((pat) => matchSimpleGlob(pat, f)))
          : rawFiles
      files.sort()
      const tree = buildTree(files)
      let output = `${parsed.uri}/\n${files.length > 0 ? tree : '(no files)\n'}`
      if (truncated) {
        output += `\n[Results truncated, showing first ${LIMIT} files. Use the glob tool to filter by pattern, or narrow the directory scope.]`
      }
      return {
        content: [{ type: 'text' as const, text: output }],
        details: { type: 'ls', path: parsed.uri, count: files.length, truncated },
        structuredOutput: { path: parsed.uri, files, truncated }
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

    log.info(`ls ${searchPath}`)

    // 经统一执行单元验证目录存在
    const dirStat = await execEnv.client.stat(searchPath)
    if (!dirStat.exists) {
      throw new Error(`Path not found: ${searchPath}`)
    }
    if (!dirStat.is_dir) {
      throw new Error(`${searchPath} is not a directory`)
    }

    // 构建 glob 排除列表
    const globs: string[] = []
    if (params.ignore) {
      for (const pattern of params.ignore) {
        globs.push(`!${pattern}`)
      }
    }

    // 经 shuvix-execd 列举文件（自动遵循 .gitignore）
    const { files, truncated } = await rgFilesList({
      cwd: searchPath,
      glob: globs.length > 0 ? globs : undefined,
      limit: LIMIT,
      signal,
      client: execEnv.client,
      isRemote: execEnv.isRemote
    })

    // 排序后构建树形输出
    files.sort()

    const relPath =
      (execEnv.isRemote
        ? posixPath.relative(baseCwd, searchPath)
        : relative(baseCwd, searchPath)) || '.'
    const tree = buildTree(files)
    // 没有文件时只剩一行目录名，模型会读成「目录不存在」，转头去翻上一层（2026-10-31 日记 bot 演练）—— 明说
    let output = `${relPath}/\n${files.length > 0 ? tree : '(no files)\n'}`

    if (truncated) {
      output += `\n[Results truncated, showing first ${LIMIT} files. Use the glob tool to filter by pattern, or narrow the directory scope.]`
    }

    // 输出长度的截断/落盘统一由 wrapToolOutput 在构建工具时处理
    return {
      content: [{ type: 'text' as const, text: output }],
      details: {
        type: 'ls',
        path: searchPath,
        count: files.length,
        truncated
      },
      structuredOutput: {
        path: relPath.split('\\').join('/'),
        files: files.map((f) => f.split('\\').join('/')),
        truncated
      }
    }
  }
}

import { registerBuiltinTool } from '../services/toolRegistry'
registerBuiltinTool({
  name: 'ls',
  group: 'ripgrep',
  execution: 'runtime',
  getLabel: () => t('tool.lsLabel'),
  getHint: () => t('tool.lsHint'),
  factory: (ctx) => new ListTool(ctx),
  presentation: BUILTIN_TOOL_PRESENTATIONS.ls.presentation,
  describe: () => ({ description: LS_DESCRIPTION, parameters: LsParamsSchema })
})
