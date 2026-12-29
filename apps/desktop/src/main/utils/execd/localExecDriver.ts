/**
 * LocalExecDriver —— 桌面端本机运行环境（`host`）的统一执行驱动。
 *
 * 与 Unkernel / 未来的 Docker / SSH 运行环境完全同构：拉起本机 `shuvix-execd --stdio`
 * 静态二进制并维护单实例 `ExecClient`；若子进程意外退出，下一次工具调用自动透明重建。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import {
  ExecClient,
  createEncryptedDuplex,
  generateExecdPskHex,
  type SysInfo
} from '@shuvix/exec-client'
import { createLogger } from '../../logger'
import { buildSpawnEnv, getToolResultsBase } from '../paths'
import { resolveHostExecdPath } from './execdBinary'
import { createChildStdioDuplex } from './nodeTransports'

const log = createLogger('LocalExecDriver')

class LocalExecManager {
  private client: ExecClient | null = null
  private child: ChildProcess | null = null
  private connecting: Promise<ExecClient> | null = null
  private generation = 0

  async getClient(): Promise<ExecClient> {
    if (this.client && !this.client.isClosed) {
      return this.client
    }
    if (this.connecting) {
      return await this.connecting
    }

    const gen = this.generation
    const p = this.spawnAndConnect(gen).finally(() => {
      if (this.connecting === p) {
        this.connecting = null
      }
    })
    this.connecting = p
    return await p
  }

  peekSysInfo(): SysInfo | null {
    return this.client && !this.client.isClosed ? this.client.info : null
  }

  private async spawnAndConnect(gen: number): Promise<ExecClient> {
    const binPath = resolveHostExecdPath()
    const psk = generateExecdPskHex()
    let toolResultsEnv: Record<string, string> | undefined
    try {
      const base = getToolResultsBase()
      if (base) toolResultsEnv = { SHUVIX_TOOL_RESULTS_DIR: base }
    } catch {
      // unit tests with partial electron/paths mock fall back to execd default temp dir
    }
    const child = spawn(binPath, ['--stdio', '--psk-stdin-line'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildSpawnEnv(toolResultsEnv),
      windowsHide: true
    })
    if (process.env.VITEST) {
      child.unref()
      ;(child.stdin as unknown as { unref?: () => void })?.unref?.()
      ;(child.stdout as unknown as { unref?: () => void })?.unref?.()
      ;(child.stderr as unknown as { unref?: () => void })?.unref?.()
    }
    const onProcessExit = (): void => {
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    process.once('exit', onProcessExit)
    child.once('exit', () => {
      process.off('exit', onProcessExit)
    })

    const rawDuplex = createChildStdioDuplex(child, (line) => {
      log.warn(`[execd] ${line}`)
    })
    let client: ExecClient
    try {
      await rawDuplex.write(new TextEncoder().encode(`${psk}\n`))
      const encryptedDuplex = await createEncryptedDuplex(rawDuplex, psk)
      client = new ExecClient(encryptedDuplex, {
        // Disable background keepalive timer in short-lived unit tests when VITEST is set
        heartbeatIntervalMs: process.env.VITEST ? 0 : 15_000
      })

      client.onClose((reason) => {
        if (this.client === client) {
          this.client = null
          this.child = null
          log.debug(`local shuvix-execd closed: ${reason}`)
        }
      })

      await client.connect()
    } catch (err) {
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGTERM')
      } catch {
        // ignore
      }
      throw err
    }

    // If stop() ran while spawnAndConnect was in flight, tear down immediately so no daemon leaks
    if (gen !== this.generation) {
      await client.shutdown(true).catch(() => undefined)
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGTERM')
      } catch {
        // ignore
      }
      throw new Error('LocalExecManager stopped while connecting')
    }

    this.child = child
    this.client = client
    return client
  }

  async stop(): Promise<void> {
    this.generation++
    const inFlight = this.connecting
    const c = this.client
    const proc = this.child
    this.client = null
    this.child = null
    if (c && !c.isClosed) {
      await c.shutdown(true).catch(() => undefined)
    }
    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
    if (inFlight) {
      await inFlight.catch(() => undefined)
    }
  }
}

export const localExecManager = new LocalExecManager()

export function getLocalExecClient(): Promise<ExecClient> {
  return localExecManager.getClient()
}

export function stopLocalExecClient(): Promise<void> {
  return localExecManager.stop()
}
