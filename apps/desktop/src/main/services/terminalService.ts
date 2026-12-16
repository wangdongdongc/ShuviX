/**
 * Terminal Service — 管理 PTY 终端实例
 *
 * - 宿主机环境（默认 / `host`）：使用 `node-pty` 创建本地伪终端；
 * - 远程运行环境（如 Unkernel 等实现 SRI Layer 3 `openTerminal` 的驱动）：
 *   通过 `runtimeDriverRegistry` 打开远程 PTY，并复用同一套输出/输入/缩放/清理生命周期。
 */

import * as pty from 'node-pty'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { isClientAlive, onClientGone, pushTo, type ClientRef } from '../ipc/registry'
import { createLogger } from '../logger'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry, type RuntimeTerminalHandle } from './runtimeEnv/driver'

const log = createLogger('Terminal')

interface TerminalBackend {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

interface TerminalInstance {
  backend: TerminalBackend
  /** 创建终端的客户端（桌面窗口 = 它的 webContents）—— pty 输出回送给它 */
  client: ClientRef
  /** 撤掉「客户端没了就收掉」的监听（只有网络客户端有） */
  stopWatching?: () => void
  /** 远程 PTY 清理数据/退出监听 */
  cleanupListeners?: () => void
}

/** 活跃的终端实例 Map: terminalId → TerminalInstance */
const terminals = new Map<string, TerminalInstance>()
/** 正在异步打开远程 PTY 的窗口取消回调：webContentsId → Set<cancel> */
const pendingWindowCancels = new Map<number, Set<() => void>>()

let counter = 0

/** 获取用户默认 shell */
function getDefaultShell(): string {
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'powershell.exe'
  }
  return process.env.SHELL || '/bin/zsh'
}

export interface CreateTerminalParams {
  cwd?: string
  cols?: number
  rows?: number
  /** 目标运行环境 ID（缺省或 `'host'` 表示本机） */
  runtimeEnvId?: string
  /** 当前项目 ID（远程环境用于挂载项目目录并将初始 cwd 落到挂载点） */
  projectId?: string
  client: ClientRef
}

function attachInstance(terminalId: string, instance: TerminalInstance, client: ClientRef): void {
  terminals.set(terminalId, instance)
  // 网络客户端（浏览器）的终端随连接走：页面关了 / 断了就收掉 pty（桌面窗口的终端照旧在主窗口关闭时收）
  if (client.kind === 'network') {
    instance.stopWatching = onClientGone(client, () => destroyTerminal(terminalId))
  }
}

async function createRemoteTerminal(
  params: CreateTerminalParams & { runtimeEnvId: string }
): Promise<{ terminalId: string }> {
  const { runtimeEnvId, projectId, cwd, cols = 80, rows = 24, client } = params
  const env = runtimeEnvStore.get(runtimeEnvId)
  if (!env) {
    throw new Error(`Runtime environment not found: ${runtimeEnvId}`)
  }
  const driver = runtimeDriverRegistry.get(env.kind)
  if (!driver?.openTerminal) {
    throw new Error(`Runtime environment "${env.name}" does not support interactive terminals`)
  }

  let clientDisconnected = !isClientAlive(client)
  const stopEarlyWatch =
    client.kind === 'network'
      ? onClientGone(client, () => {
          clientDisconnected = true
        })
      : undefined

  let unregisterWindowCancel: (() => void) | undefined
  if (client.kind === 'window') {
    const cancel = (): void => {
      clientDisconnected = true
    }
    let set = pendingWindowCancels.get(client.webContentsId)
    if (!set) {
      set = new Set()
      pendingWindowCancels.set(client.webContentsId, set)
    }
    set.add(cancel)
    unregisterWindowCancel = () => {
      set?.delete(cancel)
      if (set && set.size === 0) {
        pendingWindowCancels.delete(client.webContentsId)
      }
    }
  }

  let handle: RuntimeTerminalHandle
  try {
    handle = await driver.openTerminal(env, {
      cols,
      rows,
      ...(projectId && cwd ? { projectId, hostProjectPath: cwd } : {})
    })
  } finally {
    stopEarlyWatch?.()
    unregisterWindowCancel?.()
  }

  if (clientDisconnected || !isClientAlive(client)) {
    handle.kill()
    throw new Error('Terminal client disconnected while opening remote environment')
  }

  const terminalId = `term_${++counter}_${Date.now()}`
  const instance: TerminalInstance = { backend: handle, client }
  attachInstance(terminalId, instance, client)

  let exited = false
  let unsubData: (() => void) | undefined
  let unsubExit: (() => void) | undefined
  const cleanup = (): void => {
    instance.stopWatching?.()
    instance.stopWatching = undefined
    unsubData?.()
    unsubData = undefined
    unsubExit?.()
    unsubExit = undefined
  }
  instance.cleanupListeners = cleanup

  unsubData = handle.onData((data) => {
    if (exited) return
    pushTo(client, 'terminal:data', { terminalId, data })
  })
  unsubExit = handle.onExit(({ exitCode }) => {
    if (exited) return
    exited = true
    pushTo(client, 'terminal:exit', { terminalId, exitCode })
    if (terminals.get(terminalId) === instance) terminals.delete(terminalId)
    cleanup()
    log.info(`${terminalId} (env=${runtimeEnvId}) exited with code ${exitCode}`)
  })

  if (exited) {
    if (terminals.get(terminalId) === instance) terminals.delete(terminalId)
    cleanup()
  }

  log.info(`Created ${terminalId} (env=${runtimeEnvId}, projectId=${projectId ?? 'none'})`)
  return { terminalId }
}

/**
 * 创建一个新的终端实例
 * - 本机环境保持同步返回（兼容既有 IPC 与单测调用方式）；
 * - 远程运行环境返回 Promise，按需拉起环境并打开远程 PTY。
 */
export function createTerminal(
  params: CreateTerminalParams
): { terminalId: string } | Promise<{ terminalId: string }> {
  const { cwd, cols = 80, rows = 24, runtimeEnvId, client } = params

  if (runtimeEnvId && runtimeEnvId !== HOST_ENVIRONMENT_ID) {
    return createRemoteTerminal({ ...params, runtimeEnvId })
  }

  const terminalId = `term_${++counter}_${Date.now()}`
  const shell = getDefaultShell()

  const ptyProcess = pty.spawn(shell, [], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: cwd || process.env.HOME || '/',
    env: process.env as Record<string, string>
  })

  const instance: TerminalInstance = { backend: ptyProcess, client }
  attachInstance(terminalId, instance, client)

  // PTY 输出 → 发起方（桌面窗口按 webContents 路由 —— BrowserWindow.id 与 webContents.id 是两套 ID，
  // 主窗口偶然相等，悬浮窗会发散；它已经销毁就不发）
  ptyProcess.onData((data) => {
    pushTo(client, 'terminal:data', { terminalId, data })
  })

  // PTY 退出 → 通知发起方
  ptyProcess.onExit(({ exitCode }) => {
    pushTo(client, 'terminal:exit', { terminalId, exitCode })
    if (terminals.get(terminalId) === instance) terminals.delete(terminalId)
    instance.stopWatching?.()
    log.info(`${terminalId} exited with code ${exitCode}`)
  })

  log.info(`Created ${terminalId} (shell=${shell}, cwd=${cwd})`)
  return { terminalId }
}

/**
 * 向终端写入数据（用户键入）
 */
export function writeTerminal(terminalId: string, data: string): void {
  const inst = terminals.get(terminalId)
  if (inst) {
    inst.backend.write(data)
  }
}

/**
 * 调整终端尺寸
 */
export function resizeTerminal(terminalId: string, cols: number, rows: number): void {
  const inst = terminals.get(terminalId)
  if (inst) {
    inst.backend.resize(cols, rows)
  }
}

/**
 * 销毁终端实例
 */
export function destroyTerminal(terminalId: string): void {
  const inst = terminals.get(terminalId)
  if (inst) {
    inst.backend.kill()
    terminals.delete(terminalId)
    inst.stopWatching?.()
    inst.cleanupListeners?.()
    log.info(`Destroyed ${terminalId}`)
  }
}

/**
 * 销毁指定窗口（按 webContents.id）关联的所有终端
 */
export function destroyTerminalsByWindow(windowId: number): void {
  const cancels = pendingWindowCancels.get(windowId)
  if (cancels) {
    for (const cancel of cancels) {
      cancel()
    }
    pendingWindowCancels.delete(windowId)
  }
  for (const [id, inst] of terminals) {
    if (inst.client.kind === 'window' && inst.client.webContentsId === windowId) {
      inst.backend.kill()
      terminals.delete(id)
      inst.cleanupListeners?.()
      log.info(`Destroyed ${id} (window closed)`)
    }
  }
}
