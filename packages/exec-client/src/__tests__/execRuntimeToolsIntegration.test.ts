import { spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BASH_LOG_TAIL_BYTES,
  createExecRuntimeTools,
  type ExecRuntimeClient
} from '../../../agent-runtime/src/tools/execRuntimeTools'
import { ExecClient } from '../client'
import type { ByteDuplex } from '../transport'

// ─── Cross-platform binary resolution (self-contained copy) ──────────────

type TargetKey =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'win32-x64'
  | 'win32-arm64'
  | 'linux-x64'
  | 'linux-arm64'

const RUST_TARGET_BY_KEY: Record<TargetKey, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl'
}

function getCurrentTargetKey(): TargetKey {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (process.platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  if (process.platform === 'win32') return arch === 'arm64' ? 'win32-arm64' : 'win32-x64'
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
}

function resolveExecdBinary(): string | null {
  const fromEnv = process.env.SHUVIX_EXECD_PATH
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const key = getCurrentTargetKey()
  const binName = key.startsWith('win32-') ? 'shuvix-execd.exe' : 'shuvix-execd'
  const repoRoot = resolve(__dirname, '../../../..')

  const candidates = [
    join(repoRoot, 'apps', 'desktop', 'resources', 'execd', key, binName),
    join(repoRoot, 'crates', 'shuvix-execd', 'target', RUST_TARGET_BY_KEY[key], 'release', binName),
    join(repoRoot, 'crates', 'shuvix-execd', 'target', 'release', binName)
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

const EXECD_BIN = resolveExecdBinary()

// ─── Node ByteDuplex over child stdio (self-contained copy) ───────────────

function createChildStdioDuplex(child: ChildProcess): ByteDuplex {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  let closed = false

  const notifyClose = (reason?: string): void => {
    if (closed) return
    closed = true
    for (const fn of closeListeners) {
      try {
        fn(reason)
      } catch {
        // ignore listener errors
      }
    }
    closeListeners.clear()
    dataListeners.clear()
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    for (const fn of dataListeners) {
      fn(view)
    }
  })
  child.stderr?.resume()
  child.stdin?.on('error', () => notifyClose('stdin error'))
  child.stdout?.on('end', () => notifyClose('stdout ended'))
  child.once('exit', (code, signal) => notifyClose(`exit code=${code} signal=${signal}`))
  child.once('error', (err) => notifyClose(err.message))

  return {
    write(chunk: Uint8Array) {
      if (closed || !child.stdin || child.stdin.destroyed) return
      child.stdin.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onClose(listener) {
      if (closed) {
        queueMicrotask(() => listener('already closed'))
        return () => {}
      }
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    close() {
      notifyClose('client closed')
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
    }
  }
}

// ─── Lifecycle tracking & tool helpers ───────────────────────────────────

const trackedClients: ExecClient[] = []
const trackedChildren: ChildProcess[] = []
const trackedTempDirs: string[] = []

async function startExecdSession(defaultCwd?: string): Promise<{
  client: ExecClient
  child: ChildProcess
  tmp: string
  tools: ReturnType<typeof createExecRuntimeTools>
}> {
  if (!EXECD_BIN) throw new Error('shuvix-execd binary not found')
  const tmp = mkdtempSync(join(tmpdir(), 'shuvix-exec-tools-int-'))
  trackedTempDirs.push(tmp)
  const child = spawn(EXECD_BIN, ['--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env
  })
  trackedChildren.push(child)
  const duplex = createChildStdioDuplex(child)
  const client = new ExecClient(duplex, { heartbeatIntervalMs: 0 })
  trackedClients.push(client)
  await client.connect()

  const cwd = defaultCwd ?? tmp
  const tools = createExecRuntimeTools({
    getClient: async () => client as unknown as ExecRuntimeClient,
    defaultCwd: cwd
  })
  return { client, child, tmp, tools }
}

async function runTool(
  tools: ReturnType<typeof createExecRuntimeTools>,
  name: string,
  args: Record<string, unknown>
): Promise<{
  output: Array<{ type: 'text'; text: string }>
  details?: unknown
  isError?: boolean
}> {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`Tool not found: ${name}`)
  const result = await tool.execute(args as never, {} as never, {} as never)
  return result as unknown as {
    output: Array<{ type: 'text'; text: string }>
    details?: unknown
    isError?: boolean
  }
}

function textOf(result: { output: Array<{ type: 'text'; text: string }> }): string {
  return result.output.map((block) => block.text).join('')
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const client of trackedClients.splice(0)) {
    try {
      await client.close()
    } catch {
      // ignore
    }
  }
  for (const child of trackedChildren.splice(0)) {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
  for (const dir of trackedTempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe.skipIf(!EXECD_BIN || process.platform === 'win32')(
  'createExecRuntimeTools against real shuvix-execd',
  () => {
    it('ERT-INT-01: read uses native fs.read_text for text windows, binary detection and missing files', async () => {
      const { client, tmp, tools } = await startExecdSession()
      const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n')
      writeFileSync(join(tmp, 'note.txt'), lines)
      writeFileSync(join(tmp, 'raw.bin'), Buffer.alloc(128, 0))
      mkdirSync(join(tmp, 'subdir'))
      writeFileSync(join(tmp, 'subdir', 'x.txt'), 'x')

      const readBytesSpy = vi.spyOn(client, 'readBytes')

      const textRes = await runTool(tools, 'read', {
        path: 'note.txt',
        offset: 3,
        limit: 5
      })
      expect(textOf(textRes)).toBe(
        '3: line-3\n4: line-4\n5: line-5\n6: line-6\n7: line-7\n[Showing lines 3-7 of 20]'
      )

      const binRes = await runTool(tools, 'read', { path: 'raw.bin' })
      expect(binRes.isError).toBe(true)
      expect(textOf(binRes)).toBe(
        `Binary file (128 bytes): ${join(tmp, 'raw.bin')} — cannot display as UTF-8 text.`
      )

      const missingRes = await runTool(tools, 'read', { path: 'missing.txt' })
      expect(missingRes.isError).toBe(true)
      expect(textOf(missingRes)).toContain('File not found')

      expect(readBytesSpy).toHaveBeenCalledTimes(0)
    }, 30_000)

    it('ERT-INT-02: edit uses native fs.edit_text, maps errors, pre-checks 2 MiB cap and never falls back', async () => {
      const { client, tmp } = await startExecdSession()
      const editPath = join(tmp, 'edit.txt')
      const dupPath = join(tmp, 'dup.txt')
      const hugePath = join(tmp, 'huge.bin')
      writeFileSync(editPath, 'alpha\nbeta\ngamma\n')
      writeFileSync(dupPath, 'same\nsame\n')
      writeFileSync(hugePath, '')
      truncateSync(hugePath, 2 * 1024 * 1024 + 1)

      const onFileChange = vi.fn()
      const toolsWithEvents = createExecRuntimeTools({
        getClient: async () => client as unknown as ExecRuntimeClient,
        defaultCwd: tmp,
        onFileChange
      })

      const readBytesSpy = vi.spyOn(client, 'readBytes')
      const writeBytesSpy = vi.spyOn(client, 'writeBytes')
      const editTextSpy = vi.spyOn(client, 'editText')

      const updated = await runTool(toolsWithEvents, 'edit', {
        path: 'edit.txt',
        oldText: 'beta',
        newText: 'BETA'
      })
      expect(textOf(updated)).toBe(`Updated ${editPath}`)
      const diff = (updated.details as { diff?: unknown } | undefined)?.diff
      expect(typeof diff).toBe('string')
      expect((diff as string).length).toBeGreaterThan(0)
      expect(diff).toContain('BETA')
      expect(readFileSync(editPath, 'utf8')).toBe('alpha\nBETA\ngamma\n')
      expect(onFileChange).toHaveBeenCalledTimes(1)
      expect(onFileChange).toHaveBeenCalledWith({ portPath: editPath, kind: 'edit' })

      const multiple = await runTool(toolsWithEvents, 'edit', {
        path: 'dup.txt',
        oldText: 'same',
        newText: 'other'
      })
      expect(multiple.isError).toBe(true)
      expect(textOf(multiple)).toBe(
        `oldText matches multiple locations in ${dupPath}; provide more surrounding context.`
      )
      expect(readFileSync(dupPath, 'utf8')).toBe('same\nsame\n')

      const absent = await runTool(toolsWithEvents, 'edit', {
        path: 'edit.txt',
        oldText: 'absent-token',
        newText: 'other'
      })
      expect(absent.isError).toBe(true)
      expect(textOf(absent)).toBe(`oldText not found in ${editPath}`)

      const huge = await runTool(toolsWithEvents, 'edit', {
        path: 'huge.bin',
        oldText: 'a',
        newText: 'b'
      })
      expect(huge.isError).toBe(true)
      expect(textOf(huge)).toBe(`File too large to edit (>2 MiB): ${hugePath}`)

      expect(editTextSpy).toHaveBeenCalledTimes(3)
      expect(readBytesSpy).toHaveBeenCalledTimes(0)
      expect(writeBytesSpy).toHaveBeenCalledTimes(0)
    }, 30_000)

    it('ERT-INT-03: bash merges stdout+stderr via Mode A log file and deletes it before returning', async () => {
      const { client, tmp, tools } = await startExecdSession()
      const execSpawnSpy = vi.spyOn(client, 'execSpawn')

      const res = await runTool(tools, 'bash', {
        command: 'printf "out-a\\n" && printf "err-b\\n" >&2',
        description: 'stdout and stderr merge check'
      })

      expect(res.isError).toBeUndefined()
      expect(res.details).toEqual({
        type: 'bash',
        exitCode: 0,
        cwd: tmp,
        truncated: false
      })
      expect(textOf(res)).toContain('out-a')
      expect(textOf(res)).toContain('err-b')

      expect(execSpawnSpy).toHaveBeenCalledTimes(1)
      const spawnOpts = execSpawnSpy.mock.calls[0]![0]
      const logPath = spawnOpts.log_path
      expect(logPath).toBeTruthy()
      expect(logPath).toContain('/shuvix-exec-tools/')
      expect(logPath!.endsWith('.log')).toBe(true)
      expect(spawnOpts.stream_output).not.toBe(true)
      expect(existsSync(logPath!)).toBe(false)
    }, 30_000)

    it('ERT-INT-04: bash reads only 64 KiB tail of >165 KB output and cleans logs on non-zero exit too', async () => {
      const { client, tmp, tools } = await startExecdSession()
      const execSpawnSpy = vi.spyOn(client, 'execSpawn')

      const bigCommand =
        'i=0; while [ $i -lt 11000 ]; do echo "row-$i-0123456789abcdef"; i=$((i+1)); done; echo TAIL_SENTINEL_42'
      const bigRes = await runTool(tools, 'bash', {
        command: bigCommand,
        description: 'generate more than 64 KiB of output'
      })

      expect(bigRes.details).toEqual({
        type: 'bash',
        exitCode: 0,
        cwd: tmp,
        truncated: true
      })
      const bigText = textOf(bigRes)
      expect(bigText).toContain('TAIL_SENTINEL_42')
      expect(bigText).not.toContain('row-0-0123456789abcdef')
      expect(Buffer.byteLength(bigText)).toBeLessThanOrEqual(BASH_LOG_TAIL_BYTES + 256)

      const bigLogPath = execSpawnSpy.mock.calls[0]![0].log_path
      expect(bigLogPath).toBeTruthy()
      expect(existsSync(bigLogPath!)).toBe(false)

      const failRes = await runTool(tools, 'bash', {
        command: "printf 'before-exit\\n'; exit 9",
        description: 'exit with status 9 after output'
      })
      expect(failRes.isError).toBe(true)
      expect((failRes.details as { exitCode: number }).exitCode).toBe(9)
      expect(textOf(failRes)).toContain('before-exit')

      const failLogPath = execSpawnSpy.mock.calls[1]![0].log_path
      expect(failLogPath).toBeTruthy()
      expect(existsSync(failLogPath!)).toBe(false)
    }, 30_000)
  }
)
