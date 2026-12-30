import {
  SEP_DEFAULT_MAX_FRAME_BYTES,
  SEP_INITIAL_STREAM_CREDIT,
  SEP_PROTOCOL_VERSION,
  SepError,
  SepFrameDecoder,
  SepFrameKind,
  decodeJsonMeta,
  encodeFrame,
  encodeJsonMeta,
  type SepErrorPayload,
  type SepFrame
} from './protocol'
import type { NetHttpParams, NetHttpResult } from './protocol'
import type { ByteDuplex } from './transport'

export interface SysInfo {
  protocol: number
  version: string
  os: 'darwin' | 'linux' | 'windows' | string
  arch: 'arm64' | 'x64' | string
  shell: string
  home_dir: string
  temp_dir: string
  tool_results_dir?: string
  workspace_root?: string
  pid: number
  uid?: number
  max_frame_bytes: number
  capabilities: string[]
}

export interface FsStatResult {
  exists: boolean
  is_file?: boolean
  is_dir?: boolean
  is_symlink?: boolean
  size?: number
  mtime_ms?: number
  atime_ms?: number
  ctime_ms?: number
  mode?: number
  ino?: number
  dev?: number
  nlink?: number
}

export interface FsSetAttrParams {
  mode?: number
  size?: number
  atimeMs?: number
  mtimeMs?: number
}

export interface FsReadLinkResult {
  is_symlink: boolean
  target?: string
  resolved?: string
}

export interface FsReadBytesResult {
  bytes_read: number
  total_size: number
  eof: boolean
  data: Uint8Array
}

export interface FsReadTextOptions {
  offset?: number
  limit?: number
  maxBytes?: number
  maxLineChars?: number
  signal?: AbortSignal
}

export interface FsReadTextResult {
  kind: 'text' | 'binary'
  file_size: number
  encoding?: string
  header_note?: string
  escaped_control_chars?: boolean
  lines?: string[]
  offset: number
  total_lines?: number
  truncated_by_bytes: boolean
  has_more_lines: boolean
}

export interface FsReadImageOptions {
  maxWidth?: number
  /** Limit the long edge max(width, height) (takes precedence over maxWidth on execd) */
  maxEdge?: number
  /** Prefer lossless PNG output for PNG sources (keeps alpha), falling back to JPEG under maxBytes */
  preservePng?: boolean
  /** Pre-read original byte cap (defaults to 64 MiB, clamped to 64 MiB on execd) */
  maxOriginalBytes?: number
  maxBytes?: number
  minTokenSavingRatio?: number
  signal?: AbortSignal
}

export interface FsReadImageResult {
  mime_type: string
  format: string
  original_width?: number
  original_height?: number
  width?: number
  height?: number
  original_bytes: number
  bytes: number
  resized: boolean
  reencoded: boolean
  full_page_capped: boolean
  decode_fallback?: boolean
  data: Uint8Array
}

export interface FsEditTextOptions {
  oldText: string
  newText: string
  dryRun?: boolean
  expectedSha256?: string
  contextLines?: number
  signal?: AbortSignal
}

export interface FsEditTextResult {
  diff: string
  first_changed_line?: number
  replacer_name: string
  applied: boolean
  content_sha256: string
  file_size: number
  mtime_ms: number
  is_shuvix_md: boolean
}

export interface FsWriteBytesResult {
  bytes_written: number
  mtime_ms: number
}

export interface FsDirEntry {
  name: string
  is_dir: boolean
  is_file: boolean
  is_symlink: boolean
}

export interface FsListFilesParams {
  cwd: string
  globs?: string[]
  exclude_globs?: string[]
  ignore_gitignore?: boolean
  include_hidden?: boolean
  limit?: number
  sort_by_mtime?: boolean
  max_depth?: number
}

export interface FsListFilesResult {
  files: Array<{ path: string; mtime_ms?: number }>
  truncated: boolean
}

export interface FsGrepParams {
  cwd: string
  target?: string
  pattern: string
  include?: string
  exclude_globs?: string[]
  include_hidden?: boolean
  max_matches?: number
  max_line_chars?: number
}

export interface FsGrepMatch {
  file: string
  line: number
  text: string
}

export interface FsGrepResult {
  matches: FsGrepMatch[]
  truncated: boolean
}

export interface ExecSpawnParams {
  argv: string[]
  cwd: string
  env?: Record<string, string>
  clear_env?: boolean
  merge_stderr?: boolean
  log_path?: string
  stream_output?: boolean
  max_output_bytes?: number
  kill_on_disconnect?: boolean
}

export interface ExecExitEvent {
  proc_id: number
  exit_code: number | null
  signal: string | null
  log_bytes?: number
}

export interface ExecProcessHandle {
  readonly procId: number
  readonly pid: number
  /** Present when spawned with `stream_output: true`. */
  readonly output?: AsyncIterable<Uint8Array>
  waitExit(): Promise<ExecExitEvent>
  kill(signal?: 'SIGINT' | 'SIGTERM' | 'SIGKILL', tree?: boolean): Promise<boolean>
}

export interface PtyOpenParams {
  argv?: string[]
  cwd?: string
  env?: Record<string, string>
  cols: number
  rows: number
}

export interface PtyExitEvent {
  pty_id: number
  exit_code: number | null
  signal: string | null
}

export interface PtyHandle {
  readonly ptyId: number
  readonly pid: number
  write(data: string | Uint8Array): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  kill(): Promise<boolean>
  onData(listener: (chunk: Uint8Array) => void): () => void
  onExit(listener: (info: PtyExitEvent) => void): () => void
}

export interface SshHopExecParams {
  host: string
  port: number
  username: string
  auth_type: 'key' | 'password'
  private_key: string
  passphrase: string
  password: string
}

export interface SshTestExecParams {
  hops: SshHopExecParams[]
  timeout_ms?: number
}

export interface SshTestExecResult {
  success: boolean
  latency_ms?: number
  error?: string
}

export interface SshExecExecParams {
  session_id: string
  alias: string
  hops: SshHopExecParams[]
  command: string
  timeout_ms?: number
  spill_uri?: string
  inline_max_bytes?: number
}

export interface SshExecExecResult {
  stdout: string
  stderr: string
  exit_code: number
  timed_out: boolean
  aborted: boolean
  spilled?: boolean
  total_bytes?: number
  total_lines?: number
  disk_capped?: boolean
}

export interface SshTransferExecParams {
  session_id: string
  alias: string
  hops: SshHopExecParams[]
  local_path: string
  remote_path: string
  timeout_ms?: number
}

export interface SshTransferExecResult {
  ok: boolean
  bytes?: number
  error?: string
  timed_out?: boolean
}

export interface SshDisconnectExecParams {
  session_id: string
  alias?: string
}

export interface SshDisconnectExecResult {
  was_connected: boolean
  closed: string[]
}

export interface ExecMcpServerSpec {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
}

export interface ExecMcpToolDef {
  name: string
  description?: string
  inputSchema: {
    type: 'object'
    properties?: Record<string, object>
    required?: string[]
    [key: string]: unknown
  }
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export interface ExecMcpListToolsParams {
  server: ExecMcpServerSpec
  force_refresh?: boolean
  timeout_ms?: number
}

export interface ExecMcpListToolsResult {
  tools: ExecMcpToolDef[]
}

export interface ExecMcpCallToolParams {
  server: ExecMcpServerSpec
  tool_name: string
  arguments?: Record<string, unknown>
  timeout_ms?: number
  spill_uri?: string
  inline_max_bytes?: number
}

export interface ExecMcpCallToolResult {
  content: Array<{
    type: string
    text?: string
    data?: string
    mimeType?: string
    resource?: { text?: string; uri?: string }
  }>
  is_error: boolean
  spilled?: boolean
  total_bytes?: number
  total_lines?: number
  disk_capped?: boolean
}

export interface ExecMcpDisconnectParams {
  server_id?: string
}

export interface ExecMcpDisconnectResult {
  ok: boolean
}

export interface ExecClientOptions {
  authToken?: string
  maxFrameBytes?: number
  /** Heartbeat interval in ms (0 disables heartbeat). Default: 15_000. */
  heartbeatIntervalMs?: number
  /** Handshake timeout in ms. Default: 10_000. */
  handshakeTimeoutMs?: number
}

interface PendingReq {
  resolve: (value: { result: unknown; body: Uint8Array }) => void
  reject: (err: Error) => void
}

interface StreamReceiver {
  onData: (chunk: Uint8Array) => void
  onEnd: (error?: SepError) => void
}

interface AsyncByteQueue {
  iterable: AsyncIterable<Uint8Array>
  push: (chunk: Uint8Array) => void
  end: (err?: Error) => void
}

function createAsyncByteQueue(
  onConsume: (bytes: number) => void,
  onEarlyReturn?: () => void
): AsyncByteQueue {
  const chunks: Uint8Array[] = []
  let done = false
  let error: Error | undefined
  let waiter: (() => void) | null = null

  const wake = (): void => {
    const fn = waiter
    waiter = null
    fn?.()
  }

  const iterable: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          while (chunks.length === 0 && !done) {
            await new Promise<void>((r) => {
              waiter = r
            })
          }
          if (chunks.length > 0) {
            const next = chunks.shift()!
            onConsume(next.byteLength)
            return { value: next, done: false }
          }
          if (error) throw error
          return { value: undefined as never, done: true }
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          if (!done) {
            done = true
            chunks.length = 0
            wake()
            onEarlyReturn?.()
          }
          return { value: undefined as never, done: true }
        }
      }
    }
  }

  return {
    iterable,
    push(chunk) {
      if (done) return
      chunks.push(chunk)
      wake()
    },
    end(err) {
      if (done) return
      done = true
      error = err
      wake()
    }
  }
}

const utf8Encoder = new TextEncoder()

export class ExecClient {
  private readonly decoder: SepFrameDecoder
  private nextStreamId = 1
  private readonly pending = new Map<number, PendingReq>()
  private readonly streams = new Map<number, StreamReceiver>()
  private readonly execExitWaiters = new Map<
    number,
    { resolve: (ev: ExecExitEvent) => void; resolved?: ExecExitEvent }
  >()
  private readonly earlyExecExits = new Map<number, ExecExitEvent>()
  private readonly ptyExitListeners = new Map<number, Set<(ev: PtyExitEvent) => void>>()
  private readonly earlyPtyExits = new Map<number, PtyExitEvent>()
  private readonly closeListeners = new Set<(reason: string) => void>()

  private unsubData?: () => void
  private unsubClose?: () => void
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private missedPongs = 0
  private closed = false
  private cachedSysInfo: SysInfo | null = null

  constructor(
    private readonly transport: ByteDuplex,
    private readonly options: ExecClientOptions = {}
  ) {
    this.decoder = new SepFrameDecoder(options.maxFrameBytes ?? SEP_DEFAULT_MAX_FRAME_BYTES)
    this.unsubData = transport.onData((chunk) => this.handleIncoming(chunk))
    this.unsubClose = transport.onClose((reason) =>
      this.handleClose(reason ?? 'Execution daemon transport closed')
    )
  }

  get isClosed(): boolean {
    return this.closed
  }

  get info(): SysInfo | null {
    return this.cachedSysInfo
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  /** Perform mandatory SEP v1 `sys.hello` handshake and start liveness heartbeat. */
  async connect(): Promise<SysInfo> {
    const timeoutMs = this.options.handshakeTimeoutMs ?? 10_000
    const helloPromise = this.request<SysInfo>('sys.hello', {
      protocol_min: SEP_PROTOCOL_VERSION,
      protocol_max: SEP_PROTOCOL_VERSION,
      ...(this.options.authToken ? { auth_token: this.options.authToken } : {}),
      max_frame_bytes: this.options.maxFrameBytes ?? SEP_DEFAULT_MAX_FRAME_BYTES
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new SepError({
            code: 'TIMEOUT',
            message: `SEP handshake timed out after ${timeoutMs}ms`
          })
        )
      }, timeoutMs)
    })

    try {
      const { result } = await Promise.race([helloPromise, timeoutPromise])
      this.cachedSysInfo = result
      if (result.max_frame_bytes) {
        this.decoder.setMaxFrameBytes(result.max_frame_bytes)
      }
      this.startHeartbeat()
      return result
    } catch (err) {
      this.handleClose(err instanceof Error ? err.message : String(err))
      void this.transport.close()
      throw err
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async shutdown(killChildren = true): Promise<void> {
    if (this.closed) return
    try {
      await this.request('sys.shutdown', { kill_children: killChildren })
    } catch {
      // daemon may close immediately after sending reply
    } finally {
      this.handleClose('Client shutdown')
      await this.transport.close()
    }
  }

  async close(): Promise<void> {
    this.handleClose('Client closed')
    await this.transport.close()
  }

  // ─── fs.* ──────────────────────────────────────────────────────────

  async stat(path: string, followSymlinks = true): Promise<FsStatResult> {
    const { result } = await this.request<FsStatResult>('fs.stat', {
      path,
      follow_symlinks: followSymlinks
    })
    return result
  }

  async readLink(path: string): Promise<FsReadLinkResult> {
    const { result } = await this.request<FsReadLinkResult>('fs.read_link', { path })
    return result
  }

  async realpath(path: string, loose = false): Promise<string> {
    const { result } = await this.request<{ resolved: string }>('fs.realpath', { path, loose })
    return result.resolved
  }

  async readBytes(path: string, offset: number, length: number): Promise<FsReadBytesResult> {
    const { result, body } = await this.request<{
      bytes_read: number
      total_size: number
      eof: boolean
    }>('fs.read_bytes', { path, offset, length })
    return { ...result, data: body }
  }

  async readText(path: string, opts?: FsReadTextOptions): Promise<FsReadTextResult> {
    const params: Record<string, unknown> = { path }
    if (opts?.offset !== undefined) params.offset = opts.offset
    if (opts?.limit !== undefined) params.limit = opts.limit
    if (opts?.maxBytes !== undefined) params.max_bytes = opts.maxBytes
    if (opts?.maxLineChars !== undefined) params.max_line_chars = opts.maxLineChars
    if (opts?.signal) {
      if (opts.signal.aborted) {
        throw new SepError({ code: 'CANCELLED', message: 'readText aborted' })
      }
      const streamId = this.allocStreamId()
      const onAbort = (): void => {
        this.sendCancel(streamId, 'aborted')
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const { result } = await this.requestWithId<FsReadTextResult>(
          streamId,
          'fs.read_text',
          params
        )
        return result
      } finally {
        opts.signal.removeEventListener('abort', onAbort)
      }
    }
    const { result } = await this.request<FsReadTextResult>('fs.read_text', params)
    return result
  }

  async readImage(path: string, opts?: FsReadImageOptions): Promise<FsReadImageResult> {
    const params: Record<string, unknown> = { path }
    if (opts?.maxWidth !== undefined) params.max_width = opts.maxWidth
    if (opts?.maxEdge !== undefined) params.max_edge = opts.maxEdge
    if (opts?.preservePng !== undefined) params.preserve_png = opts.preservePng
    if (opts?.maxOriginalBytes !== undefined) params.max_original_bytes = opts.maxOriginalBytes
    if (opts?.maxBytes !== undefined) params.max_bytes = opts.maxBytes
    if (opts?.minTokenSavingRatio !== undefined) {
      params.min_token_saving_ratio = opts.minTokenSavingRatio
    }
    if (opts?.signal) {
      if (opts.signal.aborted) {
        throw new SepError({ code: 'CANCELLED', message: 'readImage aborted' })
      }
      const streamId = this.allocStreamId()
      const onAbort = (): void => {
        this.sendCancel(streamId, 'aborted')
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const { result, body } = await this.requestWithId<Omit<FsReadImageResult, 'data'>>(
          streamId,
          'fs.read_image',
          params
        )
        return { ...result, data: body }
      } finally {
        opts.signal.removeEventListener('abort', onAbort)
      }
    }
    const { result, body } = await this.request<Omit<FsReadImageResult, 'data'>>(
      'fs.read_image',
      params
    )
    return { ...result, data: body }
  }

  readStream(
    path: string,
    opts?: { offset?: number; maxBytes?: number; chunkSize?: number; signal?: AbortSignal }
  ): AsyncIterable<Uint8Array> {
    const streamId = this.allocStreamId()
    let pendingCredit = 0
    const creditThreshold = Math.floor(SEP_INITIAL_STREAM_CREDIT / 4)

    const queue = createAsyncByteQueue(
      (consumed) => {
        pendingCredit += consumed
        if (pendingCredit >= creditThreshold && !this.closed) {
          const grant = pendingCredit
          pendingCredit = 0
          this.sendCredit(streamId, grant)
        }
      },
      () => {
        this.streams.delete(streamId)
        opts?.signal?.removeEventListener('abort', onAbort)
        this.sendCancel(streamId, 'consumer_closed')
      }
    )

    const onAbort = (): void => {
      this.sendCancel(streamId, 'aborted')
    }
    if (opts?.signal) {
      if (opts.signal.aborted) {
        queue.end(new SepError({ code: 'CANCELLED', message: 'readStream aborted' }))
        return queue.iterable
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    this.streams.set(streamId, {
      onData: (chunk) => queue.push(chunk),
      onEnd: (err) => {
        opts?.signal?.removeEventListener('abort', onAbort)
        queue.end(err)
      }
    })

    try {
      this.sendRawFrame({
        kind: SepFrameKind.Req,
        streamId,
        meta: encodeJsonMeta({
          method: 'fs.read_stream',
          params: {
            path,
            ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
            ...(opts?.maxBytes !== undefined ? { max_bytes: opts.maxBytes } : {}),
            ...(opts?.chunkSize !== undefined ? { chunk_size: opts.chunkSize } : {})
          }
        })
      })
    } catch (err) {
      this.streams.delete(streamId)
      opts?.signal?.removeEventListener('abort', onAbort)
      queue.end(err instanceof Error ? err : new Error(String(err)))
    }

    return queue.iterable
  }

  async editText(path: string, opts: FsEditTextOptions): Promise<FsEditTextResult> {
    const params: Record<string, unknown> = {
      path,
      old_text: opts.oldText,
      new_text: opts.newText,
      dry_run: opts.dryRun ?? false
    }
    if (opts.expectedSha256 !== undefined) params.expected_sha256 = opts.expectedSha256
    if (opts.contextLines !== undefined) params.context_lines = opts.contextLines
    if (opts.signal) {
      if (opts.signal.aborted) {
        throw new SepError({ code: 'CANCELLED', message: 'editText aborted' })
      }
      const streamId = this.allocStreamId()
      const onAbort = (): void => {
        this.sendCancel(streamId, 'aborted')
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const { result } = await this.requestWithId<FsEditTextResult>(
          streamId,
          'fs.edit_text',
          params
        )
        return result
      } finally {
        opts.signal.removeEventListener('abort', onAbort)
      }
    }
    const { result } = await this.request<FsEditTextResult>('fs.edit_text', params)
    return result
  }

  async writeBytes(
    path: string,
    data: Uint8Array,
    opts?: {
      createDirs?: boolean
      atomic?: boolean
      append?: boolean
      offset?: number
      truncate?: boolean
      createNew?: boolean
      mode?: number
    }
  ): Promise<FsWriteBytesResult> {
    const negotiatedMaxFrame =
      this.cachedSysInfo?.max_frame_bytes ??
      this.options.maxFrameBytes ??
      SEP_DEFAULT_MAX_FRAME_BYTES
    const maxChunkBytes = Math.min(4 * 1024 * 1024, Math.max(1024, negotiatedMaxFrame - 4096))

    if (data.byteLength <= maxChunkBytes) {
      const { result } = await this.request<FsWriteBytesResult>(
        'fs.write_bytes',
        {
          path,
          create_dirs: opts?.createDirs ?? true,
          atomic: opts?.atomic ?? false,
          append: opts?.append ?? false,
          ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
          ...(opts?.truncate !== undefined ? { truncate: opts.truncate } : {}),
          ...(opts?.createNew !== undefined ? { create_new: opts.createNew } : {}),
          ...(opts?.mode !== undefined ? { mode: opts.mode } : {})
        },
        data
      )
      return result
    }

    // Large payload (> maxChunkBytes): automatically split across multiple SEP frames using
    // offset/append so writing >16MB files never hits the single-frame ceiling.
    let written = 0
    let lastMtimeMs = 0
    const isAppend = opts?.append === true
    const isCreateNew = opts?.createNew === true
    // Note: fs_ops.rs gives create_new precedence over offset (always writes from byte 0)
    const baseOffset = isCreateNew ? 0 : (opts?.offset ?? 0)

    while (written < data.byteLength) {
      const isFirst = written === 0
      const end = Math.min(data.byteLength, written + maxChunkBytes)
      const chunk = data.subarray(written, end)

      const chunkParams: Record<string, unknown> = {
        path,
        create_dirs: isFirst ? (opts?.createDirs ?? true) : false,
        atomic: false,
        append: isFirst && isCreateNew ? false : isAppend
      }
      if (isFirst && opts?.mode !== undefined) {
        chunkParams.mode = opts.mode
      }
      if (isFirst && isCreateNew) {
        chunkParams.create_new = true
      } else if (!isAppend) {
        chunkParams.offset = baseOffset + written
        chunkParams.truncate = isFirst
          ? opts?.offset !== undefined
            ? (opts.truncate ?? false)
            : true
          : false
      }

      const { result } = await this.request<FsWriteBytesResult>(
        'fs.write_bytes',
        chunkParams,
        chunk
      )
      written += chunk.byteLength
      lastMtimeMs = result.mtime_ms
    }

    return { bytes_written: written, mtime_ms: lastMtimeMs }
  }

  async netHttp(
    params: NetHttpParams,
    body?: Uint8Array,
    signal?: AbortSignal
  ): Promise<NetHttpResult & { data: Uint8Array }> {
    const { result, body: responseBody } = await this.request<NetHttpResult>(
      'net.http',
      params,
      body,
      signal
    )
    return { ...result, data: responseBody }
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    const { result } = await this.request<{ entries: FsDirEntry[] }>('fs.readdir', { path })
    return result.entries
  }

  async rename(
    from: string,
    to: string,
    opts?: { noClobber?: boolean; createDirs?: boolean }
  ): Promise<void> {
    await this.request('fs.rename', {
      from,
      to,
      no_clobber: opts?.noClobber ?? true,
      create_dirs: opts?.createDirs ?? true
    })
  }

  async remove(path: string, opts?: { recursive?: boolean; dirOnly?: boolean }): Promise<void> {
    await this.request('fs.remove', {
      path,
      ...(opts?.recursive !== undefined ? { recursive: opts.recursive } : {}),
      ...(opts?.dirOnly !== undefined ? { dir_only: opts.dirOnly } : {})
    })
  }

  async mkdir(path: string, opts?: { recursive?: boolean; mode?: number }): Promise<void> {
    await this.request('fs.mkdir', {
      path,
      recursive: opts?.recursive ?? false,
      ...(opts?.mode !== undefined ? { mode: opts.mode } : {})
    })
  }

  async setattr(path: string, attr: FsSetAttrParams): Promise<void> {
    await this.request('fs.setattr', {
      path,
      ...(attr.mode !== undefined ? { mode: attr.mode } : {}),
      ...(attr.size !== undefined ? { size: attr.size } : {}),
      ...(attr.atimeMs !== undefined ? { atime_ms: attr.atimeMs } : {}),
      ...(attr.mtimeMs !== undefined ? { mtime_ms: attr.mtimeMs } : {})
    })
  }

  async symlink(target: string, path: string): Promise<void> {
    await this.request('fs.symlink', { target, path })
  }

  async listFiles(params: FsListFilesParams, signal?: AbortSignal): Promise<FsListFilesResult> {
    const { result } = await this.request<FsListFilesResult>(
      'fs.list_files',
      params,
      undefined,
      signal
    )
    return result
  }

  async grep(params: FsGrepParams, signal?: AbortSignal): Promise<FsGrepResult> {
    const { result } = await this.request<FsGrepResult>('fs.grep', params, undefined, signal)
    return result
  }

  // ─── exec.* ────────────────────────────────────────────────────────

  async execSpawn(params: ExecSpawnParams): Promise<ExecProcessHandle> {
    const streamId = this.allocStreamId()
    let outputQueue: AsyncByteQueue | undefined

    if (params.stream_output) {
      let pendingCredit = 0
      const threshold = Math.floor(SEP_INITIAL_STREAM_CREDIT / 4)
      outputQueue = createAsyncByteQueue((consumed) => {
        pendingCredit += consumed
        if (pendingCredit >= threshold && !this.closed) {
          const grant = pendingCredit
          pendingCredit = 0
          this.sendCredit(streamId, grant)
        }
      })
      this.streams.set(streamId, {
        onData: (chunk) => outputQueue!.push(chunk),
        onEnd: (err) => outputQueue!.end(err)
      })
    }

    let spawnRes: { proc_id: number; pid: number }
    try {
      const { result } = await this.requestWithId<{ proc_id: number; pid: number }>(
        streamId,
        'exec.spawn',
        params
      )
      spawnRes = result
    } catch (err) {
      if (params.stream_output) {
        this.streams.delete(streamId)
        outputQueue?.end(err instanceof Error ? err : new Error(String(err)))
      }
      throw err
    }

    const procId = spawnRes.proc_id
    const exitPromise = new Promise<ExecExitEvent>((resolve) => {
      const early = this.earlyExecExits.get(procId)
      if (early) {
        this.earlyExecExits.delete(procId)
        resolve(early)
        return
      }
      this.execExitWaiters.set(procId, { resolve })
    })

    return {
      procId,
      pid: spawnRes.pid,
      ...(outputQueue ? { output: outputQueue.iterable } : {}),
      waitExit: () => exitPromise,
      kill: (signal = 'SIGTERM', tree = true) => this.execKill(procId, signal, tree)
    }
  }

  async execKill(
    procId: number,
    signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
    tree = true
  ): Promise<boolean> {
    const { result } = await this.request<{ ok: boolean }>('exec.kill', {
      proc_id: procId,
      signal,
      tree
    })
    return result.ok
  }

  async execList(): Promise<Array<{ proc_id: number; pid: number }>> {
    const { result } = await this.request<{ procs: Array<{ proc_id: number; pid: number }> }>(
      'exec.list',
      {}
    )
    return result.procs
  }

  // ─── pty.* ─────────────────────────────────────────────────────────

  async ptyOpen(params: PtyOpenParams): Promise<PtyHandle> {
    const streamId = this.allocStreamId()
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const bufferedEarlyChunks: Uint8Array[] = []
    let pendingCredit = 0
    const threshold = Math.floor(SEP_INITIAL_STREAM_CREDIT / 4)

    const grantFor = (bytes: number): void => {
      pendingCredit += bytes
      if (pendingCredit >= threshold && !this.closed) {
        const grant = pendingCredit
        pendingCredit = 0
        this.sendCredit(streamId, grant)
      }
    }

    this.streams.set(streamId, {
      onData: (chunk) => {
        if (dataListeners.size === 0) {
          bufferedEarlyChunks.push(chunk)
        } else {
          for (const fn of dataListeners) {
            try {
              fn(chunk)
            } catch {
              // isolate listener errors
            }
          }
        }
        grantFor(chunk.byteLength)
      },
      onEnd: () => {
        // pty.exit notification handles exit callbacks
      }
    })

    let openRes: { pty_id: number; pid: number }
    try {
      const { result } = await this.requestWithId<{ pty_id: number; pid: number }>(
        streamId,
        'pty.open',
        params
      )
      openRes = result
    } catch (err) {
      this.streams.delete(streamId)
      throw err
    }

    const ptyId = openRes.pty_id
    const exitSet = new Set<(ev: PtyExitEvent) => void>()
    let resolvedExit: PtyExitEvent | undefined = this.earlyPtyExits.get(ptyId)
    if (resolvedExit) {
      this.earlyPtyExits.delete(ptyId)
    } else {
      const dispatchExit = (ev: PtyExitEvent): void => {
        resolvedExit = ev
        for (const fn of exitSet) {
          try {
            fn(ev)
          } catch {
            // ignore
          }
        }
        exitSet.clear()
      }
      this.ptyExitListeners.set(ptyId, new Set([dispatchExit]))
    }

    return {
      ptyId,
      pid: openRes.pid,
      write: async (data) => {
        const bytes = typeof data === 'string' ? utf8Encoder.encode(data) : data
        await this.request('pty.write', { pty_id: ptyId }, bytes)
      },
      resize: async (cols, rows) => {
        await this.request('pty.resize', { pty_id: ptyId, cols, rows })
      },
      kill: async () => {
        const { result } = await this.request<{ ok: boolean }>('pty.kill', { pty_id: ptyId })
        return result.ok
      },
      onData: (listener) => {
        dataListeners.add(listener)
        if (bufferedEarlyChunks.length > 0) {
          const flush = bufferedEarlyChunks.splice(0, bufferedEarlyChunks.length)
          for (const chunk of flush) {
            try {
              listener(chunk)
            } catch {
              // ignore
            }
          }
        }
        return () => {
          dataListeners.delete(listener)
        }
      },
      onExit: (listener) => {
        if (resolvedExit) {
          const ev = resolvedExit
          queueMicrotask(() => listener(ev))
          return () => {}
        }
        exitSet.add(listener)
        return () => {
          exitSet.delete(listener)
        }
      }
    }
  }

  // ─── ssh.* ─────────────────────────────────────────────────────────

  async sshTest(params: SshTestExecParams, signal?: AbortSignal): Promise<SshTestExecResult> {
    const { result } = await this.request<SshTestExecResult>('ssh.test', params, undefined, signal)
    return result
  }

  async sshExec(params: SshExecExecParams, signal?: AbortSignal): Promise<SshExecExecResult> {
    const { result } = await this.request<SshExecExecResult>('ssh.exec', params, undefined, signal)
    return result
  }

  async sshUpload(
    params: SshTransferExecParams,
    signal?: AbortSignal
  ): Promise<SshTransferExecResult> {
    const { result } = await this.request<SshTransferExecResult>(
      'ssh.upload',
      params,
      undefined,
      signal
    )
    return result
  }

  async sshDownload(
    params: SshTransferExecParams,
    signal?: AbortSignal
  ): Promise<SshTransferExecResult> {
    const { result } = await this.request<SshTransferExecResult>(
      'ssh.download',
      params,
      undefined,
      signal
    )
    return result
  }

  async sshDisconnect(params: SshDisconnectExecParams): Promise<SshDisconnectExecResult> {
    const { result } = await this.request<SshDisconnectExecResult>('ssh.disconnect', params)
    return result
  }

  // ─── mcp.* ─────────────────────────────────────────────────────────

  async mcpListTools(
    params: ExecMcpListToolsParams,
    signal?: AbortSignal
  ): Promise<ExecMcpListToolsResult> {
    const { result } = await this.request<ExecMcpListToolsResult>(
      'mcp.list_tools',
      params,
      undefined,
      signal
    )
    return result
  }

  async mcpCallTool(
    params: ExecMcpCallToolParams,
    signal?: AbortSignal
  ): Promise<ExecMcpCallToolResult> {
    const { result } = await this.request<ExecMcpCallToolResult>(
      'mcp.call_tool',
      params,
      undefined,
      signal
    )
    return result
  }

  async mcpDisconnect(params: ExecMcpDisconnectParams): Promise<ExecMcpDisconnectResult> {
    const { result } = await this.request<ExecMcpDisconnectResult>('mcp.disconnect', params)
    return result
  }

  // ─── Internal framing & dispatch ───────────────────────────────────

  private allocStreamId(): number {
    const id = this.nextStreamId
    this.nextStreamId = this.nextStreamId >= 0x7fff_ffff ? 1 : this.nextStreamId + 1
    return id
  }

  private request<T = unknown>(
    method: string,
    params: unknown,
    body?: Uint8Array,
    signal?: AbortSignal
  ): Promise<{ result: T; body: Uint8Array }> {
    return this.requestWithId<T>(this.allocStreamId(), method, params, body, signal)
  }

  private requestWithId<T = unknown>(
    streamId: number,
    method: string,
    params: unknown,
    body?: Uint8Array,
    signal?: AbortSignal
  ): Promise<{ result: T; body: Uint8Array }> {
    if (this.closed) {
      return Promise.reject(
        new SepError({ code: 'TRANSPORT_CLOSED', message: 'ExecClient transport is closed' })
      )
    }
    if (signal?.aborted) {
      return Promise.reject(new SepError({ code: 'CANCELLED', message: `${method} aborted` }))
    }

    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        this.sendCancel(streamId, 'aborted')
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(streamId, {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(v as { result: T; body: Uint8Array })
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
      })

      try {
        this.sendRawFrame({
          kind: SepFrameKind.Req,
          streamId,
          meta: encodeJsonMeta({ method, params }),
          body
        })
      } catch (err) {
        this.pending.delete(streamId)
        signal?.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private sendCancel(streamId: number, reason?: string): void {
    if (this.closed) return
    try {
      this.sendRawFrame({
        kind: SepFrameKind.Cancel,
        streamId,
        meta: encodeJsonMeta({ reason })
      })
    } catch {
      // ignore on closing transport
    }
  }

  private sendCredit(streamId: number, bytes: number): void {
    if (this.closed || bytes <= 0) return
    try {
      this.sendRawFrame({
        kind: SepFrameKind.Credit,
        streamId,
        meta: encodeJsonMeta({ bytes })
      })
    } catch {
      // ignore on closing transport
    }
  }

  private sendRawFrame(frame: {
    kind: SepFrameKind
    flags?: number
    streamId: number
    meta?: Uint8Array
    body?: Uint8Array
  }): void {
    if (this.closed) {
      throw new SepError({ code: 'TRANSPORT_CLOSED', message: 'ExecClient transport is closed' })
    }
    const wire = encodeFrame(frame)
    void this.transport.write(wire)
  }

  private handleIncoming(chunk: Uint8Array): void {
    if (this.closed) return
    let frames: SepFrame[]
    try {
      frames = this.decoder.push(chunk)
    } catch (err) {
      this.handleClose(err instanceof Error ? err.message : 'SEP framing error')
      return
    }

    for (const frame of frames) {
      try {
        this.dispatchFrame(frame)
      } catch (err) {
        this.handleClose(err instanceof Error ? err.message : 'SEP dispatch error')
        return
      }
    }
  }

  private dispatchFrame(frame: SepFrame): void {
    switch (frame.kind) {
      case SepFrameKind.ResOk: {
        const pending = this.pending.get(frame.streamId)
        if (!pending) return
        const meta = decodeJsonMeta<{ result?: unknown }>(frame.meta)
        this.pending.delete(frame.streamId)
        pending.resolve({ result: meta.result, body: frame.body })
        break
      }
      case SepFrameKind.ResErr: {
        const pending = this.pending.get(frame.streamId)
        if (!pending) return
        const meta = decodeJsonMeta<{ error?: SepErrorPayload }>(frame.meta)
        this.pending.delete(frame.streamId)
        pending.reject(
          new SepError(meta.error ?? { code: 'INTERNAL', message: 'Unknown SEP error' })
        )
        break
      }
      case SepFrameKind.StreamData: {
        const rx = this.streams.get(frame.streamId)
        if (!rx) return
        rx.onData(frame.body)
        break
      }
      case SepFrameKind.StreamEnd: {
        const rx = this.streams.get(frame.streamId)
        if (!rx) return
        const meta = decodeJsonMeta<{ error?: SepErrorPayload }>(frame.meta)
        this.streams.delete(frame.streamId)
        rx.onEnd(meta.error ? new SepError(meta.error) : undefined)
        break
      }
      case SepFrameKind.Notify: {
        const meta = decodeJsonMeta<{ event?: string; params?: unknown }>(frame.meta)
        this.handleNotify(meta.event ?? '', meta.params)
        break
      }
      case SepFrameKind.Ping: {
        const meta = decodeJsonMeta<{ ts?: number }>(frame.meta)
        this.sendRawFrame({
          kind: SepFrameKind.Pong,
          streamId: 0,
          meta: encodeJsonMeta({ ts: meta.ts ?? 0 })
        })
        break
      }
      case SepFrameKind.Pong: {
        this.missedPongs = 0
        break
      }
      default:
        break
    }
  }

  private handleNotify(event: string, params: unknown): void {
    if (event === 'exec.exit') {
      const ev = params as ExecExitEvent
      const waiter = this.execExitWaiters.get(ev.proc_id)
      if (waiter) {
        this.execExitWaiters.delete(ev.proc_id)
        waiter.resolve(ev)
      } else {
        this.earlyExecExits.set(ev.proc_id, ev)
      }
      return
    }
    if (event === 'pty.exit') {
      const ev = params as PtyExitEvent
      const listeners = this.ptyExitListeners.get(ev.pty_id)
      if (listeners) {
        this.ptyExitListeners.delete(ev.pty_id)
        for (const fn of listeners) {
          try {
            fn(ev)
          } catch {
            // ignore
          }
        }
      } else {
        this.earlyPtyExits.set(ev.pty_id, ev)
      }
    }
  }

  private startHeartbeat(): void {
    const interval = this.options.heartbeatIntervalMs ?? 15_000
    if (interval <= 0 || this.closed) return
    this.heartbeatTimer = setInterval(() => {
      if (this.closed) return
      if (this.missedPongs >= 2) {
        this.handleClose('ExecClient heartbeat timeout')
        void this.transport.close()
        return
      }
      this.missedPongs += 1
      try {
        this.sendRawFrame({
          kind: SepFrameKind.Ping,
          streamId: 0,
          meta: encodeJsonMeta({ ts: Date.now() })
        })
      } catch {
        this.handleClose('ExecClient heartbeat write failed')
      }
    }, interval)
    // Don't keep Node event loop alive solely for heartbeat
    const maybeUnref = this.heartbeatTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  private handleClose(reason: string): void {
    if (this.closed) return
    this.closed = true

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    this.unsubData?.()
    this.unsubClose?.()
    this.unsubData = undefined
    this.unsubClose = undefined

    const err = new SepError({ code: 'TRANSPORT_CLOSED', message: reason })
    for (const p of this.pending.values()) {
      p.reject(err)
    }
    this.pending.clear()

    for (const rx of this.streams.values()) {
      rx.onEnd(err)
    }
    this.streams.clear()

    for (const [procId, waiter] of this.execExitWaiters.entries()) {
      waiter.resolve({ proc_id: procId, exit_code: null, signal: 'TRANSPORT_CLOSED' })
    }
    this.execExitWaiters.clear()

    for (const [ptyId, listeners] of this.ptyExitListeners.entries()) {
      for (const fn of listeners) {
        try {
          fn({ pty_id: ptyId, exit_code: null, signal: 'TRANSPORT_CLOSED' })
        } catch {
          // ignore
        }
      }
    }
    this.ptyExitListeners.clear()

    for (const fn of this.closeListeners) {
      try {
        fn(reason)
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear()
  }
}
