/**
 * 移动端进程内环形应用日志缓冲：按 `apps/desktop/src/shared/appLog.ts` 的行格式记录运行时日志，
 * 供「设置 → 监视器 → 应用日志」实时查看与排错。
 */
import { iosUnkernelExecDriver } from '../../runtime/iosUnkernelExecDriver'

export class MobileAppLogBuffer {
  private readonly fileId: string
  private readonly virtualPath: string
  private buf = ''
  private baseOffset = 0
  private readonly maxChars = 256 * 1024

  constructor(platformPrefix = 'ios') {
    this.fileId = `${platformPrefix}-${Date.now().toString(36)}`
    this.virtualPath = `${platformPrefix}://memory/main.log`
  }

  append(level: 'info' | 'warn' | 'error', scope: string, message: string): void {
    const now = new Date()
    const pad = (n: number, len = 2): string => String(n).padStart(len, '0')
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
    const lvl = `${level}]`.padEnd(6, ' ')
    const line = `[${ts}] [${lvl} (${scope}) ${message}\n`
    this.buf += line
    if (this.buf.length > this.maxChars) {
      const cut = this.buf.indexOf('\n', this.buf.length - this.maxChars)
      const drop =
        cut === -1 || cut >= this.buf.length - 1 ? this.buf.length - this.maxChars : cut + 1
      this.buf = this.buf.slice(drop)
      this.baseOffset += drop
    }
  }

  info(): { path: string; size: number } {
    return { path: this.virtualPath, size: this.buf.length }
  }

  tail(cursor?: { fileId: string; offset: number } | null): {
    path: string
    fileId: string
    start: number
    end: number
    text: string
    reset: boolean
    truncated: boolean
  } {
    const end = this.baseOffset + this.buf.length
    if (
      !cursor ||
      cursor.fileId !== this.fileId ||
      cursor.offset < this.baseOffset ||
      cursor.offset > end
    ) {
      return {
        path: this.virtualPath,
        fileId: this.fileId,
        start: this.baseOffset,
        end,
        text: this.buf,
        reset: true,
        truncated: this.baseOffset > 0
      }
    }
    const rel = cursor.offset - this.baseOffset
    return {
      path: this.virtualPath,
      fileId: this.fileId,
      start: cursor.offset,
      end,
      text: this.buf.slice(rel),
      reset: false,
      truncated: false
    }
  }
}

export const iosAppLog = new MobileAppLogBuffer('ios')
let consoleHookInstalled = false

export function installIosLogHooks(): void {
  if (consoleHookInstalled) return
  consoleHookInstalled = true
  iosAppLog.append('info', 'ios', 'ShuviX iOS host initialized')
  iosUnkernelExecDriver.onLog((line) => {
    iosAppLog.append('info', 'unkernel', line)
  })
  const origWarn = console.warn.bind(console)
  const origError = console.error.bind(console)
  const fmt = (args: unknown[]): string =>
    args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message
        if (typeof a === 'string') return a
        try {
          return JSON.stringify(a)
        } catch {
          return String(a)
        }
      })
      .join(' ')
  console.warn = (...args: unknown[]) => {
    iosAppLog.append('warn', 'console', fmt(args))
    origWarn(...args)
  }
  console.error = (...args: unknown[]) => {
    iosAppLog.append('error', 'console', fmt(args))
    origError(...args)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('error', (e) => {
      iosAppLog.append('error', 'window', e.message || String(e.error))
    })
    window.addEventListener('unhandledrejection', (e) => {
      iosAppLog.append('error', 'promise', String(e.reason))
    })
  }
}
