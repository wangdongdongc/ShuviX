/**
 * 宿主无关的 `shuvix-execd` 核心执行工具工厂（单一真源，零 Node.js / Electron 依赖）。
 *
 * 为任何基于 `ExecClient`（SEP v1）运行的宿主（iOS / 移动端 / 远程沙箱 / 无头宿主）提供统一、
 * 经契约校验的 9 个核心执行工具：`bash`、`read`、`write`、`edit`、`ls`、`grep`、`glob`、`move`、`delete`。
 *
 * 统一保障：
 *  - 全量 9 个工具均接入 `context.abortSignal`（含启动期竞态中止）；
 *  - `bash` 内置进程组 `SIGKILL` + 500ms 管道不关闭强退兜底 + 默认 120s / 上限 300s 超时，
 *    并返回 `{ type: 'bash', exitCode, cwd, truncated }` 供 `<TerminalView>` 渲染；
 *  - 只读工具（`read` / `ls` / `grep` / `glob`）均声明 `replay: 'safe'`，支持崩溃恢复安全重放；
 *  - `read` / `edit` 优先切到执行面原生 `fs.read_text` / `fs.edit_text`（不支持该方法的精简 client 回落本地 ≤2 MiB 处理），`edit` 校验唯一匹配并生成 Unified Diff；
 *  - `bash` 优先用 `exec.spawn(log_path)` 让输出直接落执行端临时文件（零流式跨网），结束只读尾窗 ≤64 KiB 后清理临时文件；不支持时回落 ≤512 KiB 流采集；
 *  - 工具内部异常统一转 `isError: true` 结果（仅用户主动中止抛错，使 durable 正确记为取消）。
 */
import type { FileChangeEvent } from './fileToolSuite'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { JsonValue } from '@shuvix/chat-protocol/sync'

const DEFAULT_BASH_TIMEOUT_MS = 120_000
const MAX_BASH_TIMEOUT_MS = 300_000
const MAX_READ_BYTES = 2 * 1024 * 1024
/** bash 经 log_path 原地落盘后回读的尾窗字节上限（只拉最后 64 KiB 跨网） */
export const BASH_LOG_TAIL_BYTES = 64 * 1024
/** 无 log_path 回落流采集时的字节上限（保持原 512 KiB 口径） */
const BASH_STREAM_FALLBACK_BYTES = 512 * 1024

/** 与 `@shuvix/exec-client` 的 `ExecClient` 结构兼容的最小执行客户端接口（零外部包耦合） */
export interface ExecRuntimeClient {
  readonly info?: { temp_dir?: string | null } | null
  stat(path: string): Promise<{ exists: boolean; is_dir?: boolean; size?: number }>
  readdir(path: string): Promise<Array<{ name: string; is_dir: boolean }>>
  /** 执行面原生 fs.read_text（完整 ExecClient 均具备；精简 client 可省略，工具内部回落 readBytes） */
  readText?(
    path: string,
    opts?: {
      offset?: number
      limit?: number
      maxBytes?: number
      maxLineChars?: number
      signal?: AbortSignal
    }
  ): Promise<{
    kind: 'text' | 'binary'
    file_size: number
    lines?: string[]
    offset: number
    total_lines?: number
    truncated_by_bytes: boolean
    has_more_lines: boolean
  }>
  /** 执行面原生 fs.edit_text（完整 ExecClient 均具备；精简 client 可省略，工具内部回落 readBytes+writeBytes） */
  editText?(
    path: string,
    opts: { oldText: string; newText: string; signal?: AbortSignal }
  ): Promise<{ diff: string }>
  readBytes(
    path: string,
    offset: number,
    length: number
  ): Promise<{ data: Uint8Array; eof: boolean }>
  writeBytes(
    path: string,
    data: Uint8Array,
    opts?: { createDirs?: boolean; atomic?: boolean }
  ): Promise<unknown>
  rename(from: string, to: string): Promise<unknown>
  remove(path: string): Promise<unknown>
  listFiles(opts: {
    cwd: string
    globs?: string[]
    sort_by_mtime?: boolean
    limit?: number
  }): Promise<{ files: Array<{ path: string }> }>
  grep(opts: {
    cwd: string
    pattern: string
    include?: string
    ignore_case?: boolean
    max_matches?: number
  }): Promise<{ matches: Array<{ file: string; line: number; text: string }> }>
  execSpawn(opts: {
    argv: string[]
    cwd: string
    merge_stderr?: boolean
    stream_output?: boolean
    max_output_bytes?: number
    log_path?: string
    kill_on_disconnect?: boolean
  }): Promise<{
    output?: AsyncIterable<Uint8Array>
    kill(signal?: string, processGroup?: boolean): Promise<unknown>
    waitExit(): Promise<{ exit_code: number | null; log_bytes?: number }>
  }>
}

export interface CreateExecRuntimeToolsOptions {
  /** 懒获取（或按需启动）当前环境的 `ExecClient` */
  getClient: () => Promise<ExecRuntimeClient>
  /** 默认工作目录（POSIX 路径，如 `/data/workspace`） */
  defaultCwd: string
  /** 可选：每次执行时解析当前默认工作目录（项目路径会变化时使用） */
  getDefaultCwd?: () => string
  /** 可选的环境说明，附加到 `bash` 描述末尾 */
  environmentNote?: string
  /** 可选日志回调（供宿主写入应用日志） */
  onLog?: (level: 'info' | 'warn' | 'error', scope: string, message: string) => void
  /** 可选文件改动回调（与 fileToolSuite 同一 FileChangeEvent 契约：move 报 from delete + to write） */
  onFileChange?: (e: FileChangeEvent) => void
}

function encodeUtf8(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function decodeUtf8(b: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(b)
}

export function resolvePosixPath(base: string, p: string): string {
  const raw = p.startsWith('/') ? p : `${base.replace(/\/+$/, '')}/${p}`
  const parts: string[] = []
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return '/' + parts.join('/')
}

function looksBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

function makeSimpleUnifiedDiff(path: string, oldText: string, newText: string): string {
  const oldLines = oldText.split('\n').map((l) => `-${l}`)
  const newLines = newText.split('\n').map((l) => `+${l}`)
  return `--- a/${path}\n+++ b/${path}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n${oldLines.join('\n')}\n${newLines.join('\n')}`
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise
  if (signal.aborted) throw new Error('Operation aborted')
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('Operation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

export function createExecRuntimeTools(opts: CreateExecRuntimeToolsOptions): ToolRegistration[] {
  const { getClient, defaultCwd, getDefaultCwd, environmentNote, onLog } = opts
  const currentCwd = (): string => getDefaultCwd?.() ?? defaultCwd
  const log = (level: 'info' | 'warn' | 'error', scope: string, msg: string): void => {
    onLog?.(level, scope, msg)
  }

  const readFileBounded = async (
    client: ExecRuntimeClient,
    target: string,
    signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> => {
    const chunks: Uint8Array[] = []
    let off = 0
    let truncated = false
    for (;;) {
      const r = await raceAbort(client.readBytes(target, off, 256 * 1024), signal)
      if (r.data.byteLength > 0) {
        chunks.push(r.data)
        off += r.data.byteLength
      }
      if (r.eof || r.data.byteLength === 0) break
      if (off >= MAX_READ_BYTES) {
        truncated = true
        break
      }
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0)
    const merged = new Uint8Array(total)
    let pos = 0
    for (const c of chunks) {
      merged.set(c, pos)
      pos += c.byteLength
    }
    return { bytes: merged, truncated }
  }

  const runTool = async (
    name: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<{
      output: Array<{ type: 'text'; text: string }>
      details?: JsonValue
      isError?: boolean
    }>
  ): Promise<{
    output: Array<{ type: 'text'; text: string }>
    details?: JsonValue
    isError?: boolean
  }> => {
    try {
      return await fn()
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'Operation aborted')) {
        throw err instanceof Error ? err : new Error('Operation aborted')
      }
      const msg = err instanceof Error ? err.message : String(err)
      log('error', name, msg)
      return { output: [{ type: 'text', text: msg }], isError: true }
    }
  }

  let bashLogSeq = 0
  const runText = async (
    client: ExecRuntimeClient,
    command: string,
    cwd: string,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_BASH_TIMEOUT_MS
  ): Promise<{
    text: string
    exitCode: number
    aborted?: boolean
    timedOut?: boolean
    truncated: boolean
  }> => {
    if (signal?.aborted) {
      return {
        text: 'Command aborted by user.',
        exitCode: 130,
        aborted: true,
        truncated: false
      }
    }

    // 优先 log_path Mode A：执行端 OS 直接写文件，不经 SEP STREAM_DATA 跨网推流
    const tempBase = (client.info?.temp_dir || '/tmp').replace(/\/+$/, '') || '/tmp'
    bashLogSeq += 1
    const logPath = `${tempBase}/shuvix-exec-tools/bash-${Date.now().toString(36)}-${bashLogSeq}-${Math.random().toString(36).slice(2, 8)}.log`
    let usedLogFile = false
    let handle: Awaited<ReturnType<ExecRuntimeClient['execSpawn']>>
    try {
      handle = await client.execSpawn({
        argv: ['/bin/sh', '-c', command],
        cwd,
        merge_stderr: true,
        stream_output: false,
        log_path: logPath,
        kill_on_disconnect: true
      })
      usedLogFile = true
    } catch {
      handle = await client.execSpawn({
        argv: ['/bin/sh', '-c', command],
        cwd,
        merge_stderr: true,
        stream_output: true,
        max_output_bytes: BASH_STREAM_FALLBACK_BYTES,
        kill_on_disconnect: true
      })
    }
    // 真 Mode A 句柄绝不带 SEP 输出流（execSpawn 在 stream_output:false 时不建队列）；
    // 若精简 mock 仍返回 output 流，则按兼容流模式处理，不碰临时文件路径上的 stat/readBytes/remove。
    const modeA = usedLogFile && !handle.output

    let aborted = false
    let timedOut = false
    let forceDone: (() => void) | null = null
    const forcePromise = new Promise<void>((resolve) => {
      forceDone = resolve
    })
    let graceTimer: ReturnType<typeof setTimeout> | null = null

    const triggerKill = (reason: 'abort' | 'timeout'): void => {
      if (reason === 'abort') aborted = true
      else timedOut = true
      log('warn', 'bash', `${reason} triggered, sending SIGKILL to process group`)
      void handle.kill('SIGKILL', true).catch(() => undefined)
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          forceDone?.()
        }, 500)
      }
    }

    const onAbort = (): void => triggerKill('abort')
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => triggerKill('timeout'), timeoutMs)

    const streamChunks: Uint8Array[] = []
    let streamBytes = 0
    const collect = (async () => {
      // 真机 log_path 模式 handle.output 为 undefined；仅精简 mock / 兼容 client 会返回流
      if (handle.output) {
        for await (const c of handle.output) {
          if (streamBytes < BASH_STREAM_FALLBACK_BYTES) {
            streamChunks.push(c)
            streamBytes += c.byteLength
          }
          if (aborted || timedOut) break
        }
      }
      const ev = await handle.waitExit()
      return { exit_code: ev.exit_code ?? -1, log_bytes: ev.log_bytes }
    })()

    try {
      const ev = await Promise.race([
        collect,
        forcePromise.then(() => ({ exit_code: timedOut ? 124 : 130, log_bytes: undefined }))
      ])
      const exitCode = ev.exit_code ?? -1
      let text = ''
      let truncated = false

      if (streamBytes > 0) {
        // 兼容流回落：直接用已采集到的输出字节
        const merged = new Uint8Array(streamBytes)
        let off = 0
        for (const c of streamChunks) {
          merged.set(c, off)
          off += c.byteLength
        }
        text = decodeUtf8(merged)
      } else if (modeA) {
        // 只按需回读尾窗（优先用 exit 事件里的 log_bytes 省一次 stat）
        try {
          const size: number =
            ev.log_bytes !== undefined
              ? ev.log_bytes
              : await client
                  .stat(logPath)
                  .then((st) => (st.exists ? (st.size ?? 0) : 0))
                  .catch(() => 0)
          if (size > 0) {
            const offset = Math.max(0, size - BASH_LOG_TAIL_BYTES)
            const length = Math.min(size, BASH_LOG_TAIL_BYTES)
            const r = await client.readBytes(logPath, offset, length)
            let tail = r.data
            truncated = offset > 0
            if (offset > 0 && tail.byteLength > 0) {
              // 丢掉起始半行，对齐到首个换行之后
              const nl = tail.indexOf(0x0a)
              if (nl !== -1 && nl + 1 < tail.byteLength) tail = tail.subarray(nl + 1)
            }
            text = decodeUtf8(tail)
          }
        } catch {
          // 临时日志已被清理或读失败：命令本身已结束，不因尾窗读取失败而判命令失败
        }
      }

      if (truncated) {
        text = text
          ? `${text}\n\n[Output truncated to last ${BASH_LOG_TAIL_BYTES} bytes]`
          : `[Output truncated to last ${BASH_LOG_TAIL_BYTES} bytes]`
      }
      if (aborted) {
        text = text ? `${text}\n\n[Command aborted by user]` : '[Command aborted by user]'
      } else if (timedOut) {
        const sec = Math.round(timeoutMs / 1000)
        text = text
          ? `${text}\n\n[Command timed out after ${sec}s and was terminated]`
          : `[Command timed out after ${sec}s and was terminated]`
      }
      return { text, exitCode, aborted, timedOut, truncated }
    } finally {
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      signal?.removeEventListener('abort', onAbort)
      if (modeA) {
        // 尽力清理执行面临时日志文件（含中止/超时路径），失败不影响命令结果
        try {
          await client.remove(logPath)
        } catch {
          // 忽略清理失败
        }
      }
    }
  }

  const bashDesc = environmentNote
    ? `Execute a shell command inside the runtime sandbox (${defaultCwd}). ${environmentNote}`
    : `Execute a shell command inside the runtime sandbox (${defaultCwd}).`

  return [
    {
      name: 'bash',
      description: bashDesc,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run via /bin/sh -c' },
          description: { type: 'string', description: 'Brief human-readable description' },
          cwd: { type: 'string', description: 'Optional working directory inside sandbox' },
          timeout: {
            type: 'number',
            description: 'Optional timeout in seconds (default 120, max 300)'
          }
        },
        required: ['command', 'description']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { command: string; cwd?: string; timeout?: number }
        const signal = context?.abortSignal
        return await runTool('bash', signal, async () => {
          const timeoutMs = Math.min(
            MAX_BASH_TIMEOUT_MS,
            Math.max(5_000, Math.round((args.timeout ?? DEFAULT_BASH_TIMEOUT_MS / 1000) * 1000))
          )
          log('info', 'bash', `exec: ${args.command.slice(0, 120)}`)
          const client = await raceAbort(getClient(), signal)
          const root = currentCwd()
          const cwd = args.cwd ? resolvePosixPath(root, args.cwd) : root
          const res = await runText(client, args.command, cwd, signal, timeoutMs)
          log(
            res.exitCode === 0 ? 'info' : 'warn',
            'bash',
            `done exit=${res.exitCode}${res.aborted ? ' (aborted)' : ''}${res.timedOut ? ' (timeout)' : ''}`
          )
          if (res.aborted) {
            throw new Error('Operation aborted')
          }
          const body = res.text || `(exit ${res.exitCode}, no output)`
          return {
            output: [{ type: 'text', text: body }],
            details: {
              type: 'bash',
              exitCode: res.exitCode,
              cwd,
              truncated: res.truncated
            },
            ...(res.exitCode !== 0 || res.timedOut ? { isError: true } : {})
          }
        })
      }
    },
    {
      name: 'read',
      replay: 'safe',
      description: 'Read a text file or list a directory inside the runtime sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File or directory path' },
          offset: { type: 'number', description: '1-based start line' },
          limit: { type: 'number', description: 'Maximum lines to return' }
        },
        required: ['path']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string; offset?: number; limit?: number }
        const signal = context?.abortSignal
        return await runTool('read', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const target = resolvePosixPath(currentCwd(), args.path)
          const st = await raceAbort(client.stat(target), signal)
          if (!st.exists) {
            return { output: [{ type: 'text', text: `File not found: ${target}` }], isError: true }
          }
          if (st.is_dir) {
            const entries = await raceAbort(client.readdir(target), signal)
            const listing = entries
              .map((e) => (e.is_dir ? `${e.name}/` : e.name))
              .sort()
              .join('\n')
            return { output: [{ type: 'text', text: listing || '(empty directory)' }] }
          }
          if (typeof client.readText === 'function') {
            const start = Math.max(1, args.offset ?? 1)
            const limit = args.limit ?? 500
            const res = await client.readText(target, {
              offset: start,
              limit,
              maxBytes: MAX_READ_BYTES,
              ...(signal ? { signal } : {})
            })
            if (res.kind === 'binary') {
              return {
                output: [
                  {
                    type: 'text',
                    text: `Binary file (${res.file_size} bytes): ${target} — cannot display as UTF-8 text.`
                  }
                ],
                isError: true
              }
            }
            const lines = res.lines ?? []
            const shownStart = res.offset || start
            const numbered = lines.map((l, i) => `${shownStart + i}: ${l}`).join('\n')
            const hasMore =
              res.has_more_lines ||
              res.truncated_by_bytes ||
              (lines.length > 0 &&
                res.total_lines !== undefined &&
                shownStart + lines.length - 1 < res.total_lines)
            let text = numbered
            if (hasMore) {
              const endLine = lines.length > 0 ? shownStart + lines.length - 1 : shownStart
              const totalPart = res.total_lines !== undefined ? ` of ${res.total_lines}` : ''
              const capNote = res.truncated_by_bytes ? ' (byte cap reached)' : ''
              text = `${numbered ? `${numbered}\n` : ''}[Showing lines ${shownStart}-${endLine}${totalPart}${capNote}]`
            }
            return { output: [{ type: 'text', text }] }
          }
          const { bytes, truncated } = await readFileBounded(client, target, signal)
          if (looksBinary(bytes)) {
            return {
              output: [
                {
                  type: 'text',
                  text: `Binary file (${st.size} bytes): ${target} — cannot display as UTF-8 text.`
                }
              ],
              isError: true
            }
          }
          const lines = decodeUtf8(bytes).split('\n')
          const start = Math.max(1, args.offset ?? 1)
          const limit = args.limit ?? 500
          const slice = lines.slice(start - 1, start - 1 + limit)
          let numbered = slice.map((l, i) => `${start + i}: ${l}`).join('\n')
          if (truncated || start - 1 + slice.length < lines.length) {
            numbered += `\n[Showing lines ${start}-${start + slice.length - 1} of ${lines.length}${truncated ? '+ (2 MiB cap reached)' : ''}]`
          }
          return { output: [{ type: 'text', text: numbered }] }
        })
      }
    },
    {
      name: 'write',
      description: 'Write or overwrite a text file inside the runtime sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          content: { type: 'string', description: 'Full file content' }
        },
        required: ['path', 'content']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string; content: string }
        const signal = context?.abortSignal
        return await runTool('write', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const target = resolvePosixPath(currentCwd(), args.path)
          const bytes = encodeUtf8(args.content)
          await raceAbort(
            client.writeBytes(target, bytes, { createDirs: true, atomic: true }),
            signal
          )
          opts.onFileChange?.({ portPath: target, kind: 'write' })
          return {
            output: [{ type: 'text', text: `Wrote ${bytes.byteLength} bytes to ${target}` }]
          }
        })
      }
    },
    {
      name: 'edit',
      description: 'Replace exact text inside a file in the runtime sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          oldText: { type: 'string', description: 'Exact text to replace (must be unique)' },
          newText: { type: 'string', description: 'Replacement text' }
        },
        required: ['path', 'oldText', 'newText']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string; oldText: string; newText: string }
        const signal = context?.abortSignal
        return await runTool('edit', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const target = resolvePosixPath(currentCwd(), args.path)
          if (typeof client.editText === 'function') {
            try {
              const st = await raceAbort(client.stat(target), signal)
              if (st.exists && (st.size ?? 0) > MAX_READ_BYTES) {
                return {
                  output: [{ type: 'text', text: `File too large to edit (>2 MiB): ${target}` }],
                  isError: true
                }
              }
              const res = await client.editText(target, {
                oldText: args.oldText,
                newText: args.newText,
                ...(signal ? { signal } : {})
              })
              opts.onFileChange?.({ portPath: target, kind: 'edit' })
              return {
                output: [{ type: 'text', text: `Updated ${target}` }],
                details: {
                  diff: res.diff || makeSimpleUnifiedDiff(target, args.oldText, args.newText)
                }
              }
            } catch (err) {
              const code = (err as { code?: string } | null)?.code
              const msg = err instanceof Error ? err.message : String(err)
              if (code === 'EEDIT_NOT_FOUND') {
                return {
                  output: [{ type: 'text', text: `oldText not found in ${target}` }],
                  isError: true
                }
              }
              if (code === 'EEDIT_MULTIPLE') {
                return {
                  output: [
                    {
                      type: 'text',
                      text: `oldText matches multiple locations in ${target}; provide more surrounding context.`
                    }
                  ],
                  isError: true
                }
              }
              if (code === 'EFBIG') {
                return {
                  output: [{ type: 'text', text: `File too large to edit (>2 MiB): ${target}` }],
                  isError: true
                }
              }
              if (code === 'EINVAL' && msg.includes('oldText is empty')) {
                return {
                  output: [{ type: 'text', text: msg }],
                  isError: true
                }
              }
              throw err
            }
          }
          const { bytes, truncated } = await readFileBounded(client, target, signal)
          if (truncated) {
            return {
              output: [{ type: 'text', text: `File too large to edit (>2 MiB): ${target}` }],
              isError: true
            }
          }
          const src = decodeUtf8(bytes)
          const idx = src.indexOf(args.oldText)
          if (idx === -1) {
            return {
              output: [{ type: 'text', text: `oldText not found in ${target}` }],
              isError: true
            }
          }
          if (src.indexOf(args.oldText, idx + 1) !== -1) {
            return {
              output: [
                {
                  type: 'text',
                  text: `oldText matches multiple locations in ${target}; provide more surrounding context.`
                }
              ],
              isError: true
            }
          }
          const next = src.slice(0, idx) + args.newText + src.slice(idx + args.oldText.length)
          await raceAbort(
            client.writeBytes(target, encodeUtf8(next), { createDirs: true, atomic: true }),
            signal
          )
          opts.onFileChange?.({ portPath: target, kind: 'edit' })
          return {
            output: [{ type: 'text', text: `Updated ${target}` }],
            details: { diff: makeSimpleUnifiedDiff(target, args.oldText, args.newText) }
          }
        })
      }
    },
    {
      name: 'ls',
      replay: 'safe',
      description: 'List files inside a directory in the runtime sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `Directory path (defaults to ${defaultCwd})` }
        }
      },
      execute: async (rawArgs, _api, context) => {
        const args = (rawArgs ?? {}) as { path?: string }
        const signal = context?.abortSignal
        return await runTool('ls', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const root = currentCwd()
          const dir = args.path ? resolvePosixPath(root, args.path) : root
          const listed = await raceAbort(client.listFiles({ cwd: dir, limit: 500 }), signal)
          return {
            output: [
              { type: 'text', text: listed.files.map((f) => f.path).join('\n') || '(no files)' }
            ]
          }
        })
      }
    },
    {
      name: 'grep',
      replay: 'safe',
      description: 'Search file contents by regex inside the runtime sandbox.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern' },
          path: { type: 'string', description: 'Directory or file path' },
          include: { type: 'string', description: 'Optional glob filter (e.g. *.ts)' },
          glob: { type: 'string', description: 'Alias for include' },
          ignoreCase: { type: 'boolean', description: 'Case-insensitive search' }
        },
        required: ['pattern']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as {
          pattern: string
          path?: string
          include?: string
          glob?: string
          ignoreCase?: boolean
        }
        const signal = context?.abortSignal
        return await runTool('grep', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const base = currentCwd()
          const root = args.path ? resolvePosixPath(base, args.path) : base
          const include = args.include ?? args.glob
          const res = await raceAbort(
            client.grep({
              cwd: root,
              pattern: args.pattern,
              ...(args.ignoreCase ? { ignore_case: true } : {}),
              ...(include ? { include } : {}),
              max_matches: 100
            }),
            signal
          )
          const out = res.matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join('\n')
          return { output: [{ type: 'text', text: out || 'No matches found' }] }
        })
      }
    },
    {
      name: 'glob',
      replay: 'safe',
      description: 'Find files matching a glob pattern inside the runtime sandbox.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern' },
          path: { type: 'string', description: 'Search root' }
        },
        required: ['pattern']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { pattern: string; path?: string }
        const signal = context?.abortSignal
        return await runTool('glob', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const base = currentCwd()
          const root = args.path ? resolvePosixPath(base, args.path) : base
          const res = await raceAbort(
            client.listFiles({
              cwd: root,
              globs: [args.pattern],
              sort_by_mtime: true,
              limit: 200
            }),
            signal
          )
          return {
            output: [
              { type: 'text', text: res.files.map((f) => f.path).join('\n') || 'No matching files' }
            ]
          }
        })
      }
    },
    {
      name: 'move',
      description: 'Move or rename a file or directory inside the sandbox.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' }
        },
        required: ['from', 'to']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { from: string; to: string }
        const signal = context?.abortSignal
        return await runTool('move', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const root = currentCwd()
          const from = resolvePosixPath(root, args.from)
          const to = resolvePosixPath(root, args.to)
          await raceAbort(client.rename(from, to), signal)
          opts.onFileChange?.({ portPath: from, kind: 'delete' })
          opts.onFileChange?.({ portPath: to, kind: 'write' })
          return { output: [{ type: 'text', text: `Moved ${from} -> ${to}` }] }
        })
      }
    },
    {
      name: 'delete',
      description: 'Delete a file or empty directory inside the sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' }
        },
        required: ['path']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string }
        const signal = context?.abortSignal
        return await runTool('delete', signal, async () => {
          const client = await raceAbort(getClient(), signal)
          const target = resolvePosixPath(currentCwd(), args.path)
          await raceAbort(client.remove(target), signal)
          opts.onFileChange?.({ portPath: target, kind: 'delete' })
          return { output: [{ type: 'text', text: `Deleted ${target}` }] }
        })
      }
    }
  ]
}
