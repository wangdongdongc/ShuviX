/**
 * CLI 服务 —— 暴露一组本地 IPC 端点，供随 app 一起分发的 `shuvix-cli` 调用。
 *
 * 传输：
 *   - POSIX：Unix domain socket，路径 ~/.shuvix/cli.sock（mode 0600）
 *   - Windows：named pipe，路径 \\.\pipe\shuvix-cli-<username>
 *
 * 鉴权：随 app 启动生成 32 字节随机 token，写入 ~/.shuvix/cli-token（mode 0600）。
 *      CLI 客户端在请求 JSON 里附带 token；不匹配立刻断开。
 *
 * 协议：每条消息一行 JSON
 *   request:  { token, command, params, sessionId?, sessionKey? }
 *   response: { success: true, data } | { success: false, error }
 *
 * 会话：命令环境里的 SHUVIX_SESSION_ID 与 SHUVIX_SESSION_KEY 由 CLI 带上，核对见 cliSession.ts ——
 * 对不上就当这次调用不属于任何会话（不能凭一个自报的 id 去动别的会话）。
 */

import { createServer, type Server, type Socket } from 'net'
import { randomBytes } from 'crypto'
import { writeFileSync, unlinkSync, existsSync, chmodSync, mkdirSync, type PathLike } from 'fs'
import { join } from 'path'
import { platform, userInfo } from 'os'
import { createLogger } from '../logger'
import { getShuvixConfigRoot } from '../utils/paths'
import { verifiedCliSession } from './cliSession'
import { stopBgTaskByAgent, stopTaskByAgentId } from './bgTaskService'
import { runPolicyCheck, type PolicyCheckDeps } from './policyCheck'

const log = createLogger('cliServer')

interface Request {
  token: string
  command: string
  params?: Record<string, unknown>
  /** 可选：调用方所属 ShuviX 会话 id，由 bash 工具通过 env 注入到 CLI */
  sessionId?: string
  /** 与 sessionId 配对的会话 key（cliSession.ts）；对不上 sessionId 就不算数 */
  sessionKey?: string
}

interface Response {
  success: boolean
  data?: unknown
  error?: string
}

type Handler = (params: Record<string, unknown>, sessionId: string | undefined) => Promise<unknown>

class CliServer {
  private server: Server | null = null
  private token: string = ''
  private socketPathCache: string | null = null
  private handlers = new Map<string, Handler>()
  /** `shuvix policy check` 的宿主依赖（主入口注入：策略服务 / 网络状态 / 安全上下文 —— 直接 import 会成环） */
  private policyCheckDeps: (() => PolicyCheckDeps) | null = null

  constructor() {
    this.registerHandlers()
  }

  // ────────────────────── lifecycle ──────────────────────

  async start(): Promise<void> {
    this.token = randomBytes(32).toString('hex')
    const tp = this.tokenPath()
    this.ensureDir(getShuvixConfigRoot())
    writeFileSync(tp, this.token, 'utf-8')
    if (!this.isWindows()) {
      try {
        chmodSync(tp, 0o600)
      } catch (e) {
        log.warn('chmod token failed:', e)
      }
    }

    const sp = this.socketPath()
    if (!this.isWindows() && existsSync(sp as PathLike)) {
      // 旧 socket 残留：直接 unlink 后重建
      try {
        unlinkSync(sp as PathLike)
      } catch (e) {
        log.warn('unlink stale socket failed:', e)
      }
    }

    this.server = createServer((sock) => this.handleConnection(sock))
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(sp, () => {
        this.server!.removeListener('error', reject)
        if (!this.isWindows()) {
          try {
            chmodSync(sp as PathLike, 0o600)
          } catch (e) {
            log.warn('chmod socket failed:', e)
          }
        }
        log.info(`CLI server listening at ${sp}`)
        resolve()
      })
    })
  }

  stop(): void {
    if (this.server) {
      try {
        this.server.close()
      } catch (e) {
        log.warn('close server failed:', e)
      }
      this.server = null
    }
    if (!this.isWindows()) {
      const sp = this.socketPath()
      if (existsSync(sp as PathLike)) {
        try {
          unlinkSync(sp as PathLike)
        } catch (e) {
          log.warn('unlink socket on stop failed:', e)
        }
      }
      const tp = this.tokenPath()
      if (existsSync(tp)) {
        try {
          unlinkSync(tp)
        } catch (e) {
          log.warn('unlink token on stop failed:', e)
        }
      }
    }
  }

  setPolicyCheckDeps(deps: (() => PolicyCheckDeps) | null): void {
    this.policyCheckDeps = deps
  }

  // ────────────────────── paths ──────────────────────

  /**
   * 本次启动的鉴权 token（`~/.shuvix/cli-token` 的内容）。Chrome 桥服务与 CLI 共用它：
   * 原生消息宿主读的是同一个文件。start 之前为空串（桥服务据此拒绝一切连接）。
   */
  getToken(): string {
    return this.token
  }

  /** 给 bash 工具注入 env 时用：返回 CLI 套接字 / token 文件路径 */
  getPaths(): { socketPath: string; tokenPath: string } {
    return { socketPath: this.socketPath(), tokenPath: this.tokenPath() }
  }

  private isWindows(): boolean {
    return platform() === 'win32'
  }

  private socketPath(): string {
    if (this.socketPathCache) return this.socketPathCache
    if (this.isWindows()) {
      let user = 'shuvix'
      try {
        user = userInfo().username || 'shuvix'
      } catch {
        user = process.env.USER?.trim() || 'shuvix'
      }
      this.socketPathCache = `\\\\.\\pipe\\shuvix-cli-${user}`
    } else {
      this.socketPathCache = join(getShuvixConfigRoot(), 'cli.sock')
    }
    return this.socketPathCache
  }

  private tokenPath(): string {
    return join(getShuvixConfigRoot(), 'cli-token')
  }

  private ensureDir(dir: string): void {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
  }

  // ────────────────────── connection / dispatch ──────────────────────

  private handleConnection(sock: Socket): void {
    let buf = ''
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf-8')
      // 简化：协议规定一条请求一行 JSON，处理后立即关闭连接
      const newlineIdx = buf.indexOf('\n')
      if (newlineIdx === -1) return
      const line = buf.slice(0, newlineIdx)
      buf = ''
      this.processRequest(line, sock).catch((err) => {
        log.warn('processRequest failed:', err)
        try {
          this.respond(sock, { success: false, error: (err as Error).message })
        } catch {
          /* ignore */
        }
      })
    })
    sock.on('error', (err) => log.warn('socket error:', err))
  }

  private respond(sock: Socket, resp: Response): void {
    try {
      sock.end(JSON.stringify(resp) + '\n')
    } catch (e) {
      log.warn('respond failed:', e)
    }
  }

  private async processRequest(line: string, sock: Socket): Promise<void> {
    let req: Request
    try {
      req = JSON.parse(line)
    } catch {
      this.respond(sock, { success: false, error: 'invalid JSON' })
      return
    }

    if (!this.token || req.token !== this.token) {
      this.respond(sock, { success: false, error: 'invalid token' })
      return
    }

    const handler = this.handlers.get(req.command)
    if (!handler) {
      this.respond(sock, { success: false, error: `unknown command: ${req.command}` })
      return
    }

    const sessionId = verifiedCliSession(req.sessionId, req.sessionKey)
    if (req.sessionId && !sessionId) {
      log.warn(
        `CLI request claims session ${req.sessionId} without a matching key; treated as no session`
      )
    }

    try {
      const data = await handler(req.params || {}, sessionId)
      this.respond(sock, { success: true, data })
    } catch (e) {
      this.respond(sock, { success: false, error: (e as Error).message })
    }
  }

  // ────────────────────── handlers ──────────────────────

  private registerHandlers(): void {
    // 停本会话的一条后台任务：沙箱里的命令够不到上一条命令起的进程（见 bgTaskService.stopBgTaskByAgent）
    this.handlers.set('task.stop', async (p, sessionId) => {
      if (!sessionId)
        throw new Error('SHUVIX_SESSION_ID is not set — run this from a ShuviX command')
      // 任务 id（ssh 远端任务的回执给的就是它）：不是纯数字的一律按 id 认
      if (typeof p.task === 'string' && p.task !== '') {
        const result = stopTaskByAgentId(sessionId, p.task)
        if (result === 'not-found')
          throw new Error(`no background task with id ${p.task} in this session`)
        return result === 'stopped'
          ? `stopping background task ${p.task}`
          : `task ${p.task} is not running`
      }
      const raw = p.pid
      const pid =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/.test(raw)
            ? Number(raw)
            : NaN
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('pid must be a positive integer')
      const result = stopBgTaskByAgent(sessionId, pid)
      if (result === 'not-found')
        throw new Error(`no background task with pid ${pid} in this session`)
      return result === 'stopped' ? `stopping background task ${pid}` : `task ${pid} is not running`
    })

    // 核对一份远程访问策略（policyCheck.ts）：文件由 CLI 进程自己读（受沙箱 / 策略约束），这里只收全文
    this.handlers.set('policy.check', async (p) => {
      const deps = this.policyCheckDeps?.()
      if (!deps) throw new Error('policy check is not available in this ShuviX')
      const raw = p.file as { path?: unknown; text?: unknown } | undefined
      const file =
        raw && typeof raw.path === 'string' && typeof raw.text === 'string'
          ? { path: raw.path, text: raw.text }
          : undefined
      const flags = (Array.isArray(p.flags) ? p.flags : []).filter(
        (pair): pair is [string, string] =>
          Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      )
      return runPolicyCheck({ ...(file ? { file } : {}), flags }, deps)
    })

    // 组件的命令（`shuvix widget …`）删掉了：组件的操作全部经 `widget` 工具（tools/widget.ts）—— CLI 只认得出
    // 会话，不经会话的组件授权；它交出去的组件令牌也不知道是哪条会话（docs/widget-tool-design.md §19、D12）

    // 浏览器自动化不再走 CLI —— agent 统一用内置 `browser` 工具（services/browser 的 backend）。
  }
}

export const cliServer = new CliServer()
