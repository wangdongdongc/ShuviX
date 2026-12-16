/**
 * Guest Linux shell 执行器：
 *  - 使用独立进程组（`detached: true`）拉起 `/bin/sh -c <command>`；
 *  - 超时或收到 `AbortSignal` 时向整个进程组（`-pid`）先发 `SIGTERM`、宽限后兜底 `SIGKILL`，
 *    彻底清理 `go compile` 等孙进程，避免留下 `PPID=1` 孤儿进程拖垮单核环境；
 *  - 超时/中止时在输出末尾给出明确诊断标签，不再静默压缩成无说明的 `[exitCode=1]`。
 */
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'

export const DEFAULT_GUEST_BASH_TIMEOUT_MS = 120_000
export const MIN_GUEST_BASH_TIMEOUT_MS = 1_000
export const MAX_GUEST_BASH_TIMEOUT_MS = 600_000
export const MAX_GUEST_BASH_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_KILL_GRACE_MS = 2_000

export interface GuestShellOptions {
  command: string
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  /** SIGTERM 后升级到 SIGKILL 的宽限时间（ms），默认 2000 */
  killGraceMs?: number
  /** 输出字节上限，默认 4 MiB */
  maxOutputBytes?: number
}

export interface GuestShellResult {
  text: string
  isError: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  truncated: boolean
}

function sendSignalToProcessGroup(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, sig)
    return true
  } catch {
    try {
      process.kill(pid, sig)
      return true
    } catch {
      return false
    }
  }
}

function isExistingDirectory(dir: string): boolean {
  if (!dir) return false
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export async function runGuestShellCommand(options: GuestShellOptions): Promise<GuestShellResult> {
  const {
    command,
    cwd,
    signal,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    maxOutputBytes = MAX_GUEST_BASH_OUTPUT_BYTES
  } = options

  const rawTimeout = Number(options.timeoutMs)
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(MAX_GUEST_BASH_TIMEOUT_MS, Math.max(MIN_GUEST_BASH_TIMEOUT_MS, rawTimeout))
      : DEFAULT_GUEST_BASH_TIMEOUT_MS

  if (signal?.aborted) {
    return {
      text: '[Aborted before start]',
      isError: true,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      truncated: false
    }
  }

  return await new Promise<GuestShellResult>((resolve) => {
    const effectiveCwd = isExistingDirectory(cwd) ? cwd : '/'
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: effectiveCwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let collectedBytes = 0
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false
    let terminating = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    const appendChunk = (target: Buffer[], chunk: Buffer): void => {
      if (truncated) return
      const remaining = maxOutputBytes - collectedBytes
      if (remaining <= 0) {
        truncated = true
        return
      }
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining))
        collectedBytes += remaining
        truncated = true
      } else {
        target.push(chunk)
        collectedBytes += chunk.length
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, chunk))
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderrChunks, chunk))

    const terminateGroup = (): void => {
      if (terminating || settled) return
      terminating = true
      const pid = child.pid
      if (typeof pid === 'number' && pid > 0) {
        sendSignalToProcessGroup(pid, 'SIGTERM')
        graceTimer = setTimeout(() => {
          if (!settled) {
            sendSignalToProcessGroup(pid, 'SIGKILL')
          }
        }, killGraceMs)
        graceTimer.unref?.()
      } else {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
    }

    const timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      terminateGroup()
    }, timeoutMs)
    timeoutTimer.unref?.()

    const onAbort = (): void => {
      if (settled) return
      aborted = true
      terminateGroup()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = (
      exitCode: number | null,
      exitSignal: NodeJS.Signals | null,
      spawnError?: Error
    ): void => {
      if (settled) return
      settled = true
      cleanup()

      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const bodyParts = [stdout, stderr].filter(Boolean)
      let body = bodyParts.join('\n').trim()
      if (truncated) {
        const note = `[Output truncated at ${Math.round(maxOutputBytes / 1024)} KiB]`
        body = body ? `${body}\n${note}` : note
      }

      let footer: string
      let isError: boolean
      if (spawnError) {
        footer = `[Failed to spawn shell: ${spawnError.message}]`
        isError = true
      } else if (timedOut) {
        const secs = Math.round((timeoutMs / 1000) * 10) / 10
        footer = `[Timed out after ${secs}s; process group terminated. Pass a larger timeoutMs (up to ${MAX_GUEST_BASH_TIMEOUT_MS}) if this command needs more time.]`
        isError = true
      } else if (aborted) {
        footer = '[Aborted; process group terminated]'
        isError = true
      } else if (exitSignal) {
        footer = `[Terminated by signal ${exitSignal}]`
        isError = true
      } else {
        const code = exitCode ?? 0
        footer = `[exitCode=${code}]`
        isError = code !== 0
      }

      const text = body ? `${body}\n\n${footer}` : footer
      resolve({
        text,
        isError,
        exitCode,
        signal: exitSignal,
        timedOut,
        aborted,
        truncated
      })
    }

    child.on('error', (err) => finish(null, null, err))
    child.on('close', (code, sig) => finish(code, sig))
  })
}
