/**
 * Terminal Service — 统一经 `shuvix-execd`（SEP v1 `pty.*`）管理所有本机与远程 PTY 终端实例。
 *
 * - 本机环境（`host` / 缺省）：经 `getLocalExecClient().ptyOpen(...)` 打开本机伪终端（不再依赖 `node-pty`）；
 * - 远程运行环境（Unkernel / 未来 Docker / SSH）：经 `runtimeDriverRegistry` 取得环境 `ExecClient`
 *   并按需挂载工作区，复用完全相同的 `ptyOpen` / `write` / `resize` / `kill` 生命周期。
 */
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOST_ENVIRONMENT_ID, workspaceModeOfEnv } from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  assertMountedGuestWorkspace,
  resolveWorkspaceMountSpec
} from '@shuvix/chat-protocol/sessionWorkspace'
import type { ExecClient, PtyHandle } from '@shuvix/exec-client'
import { isClientAlive, onClientGone, pushTo, type ClientRef } from '../ipc/registry'
import { createLogger } from '../logger'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { getLocalExecClient } from '../utils/execd/localExecDriver'
import { getTempWorkspace, getTempWorkspaceBase } from '../utils/paths'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'

const log = createLogger('Terminal')

interface TerminalInstance {
  handle: PtyHandle
  client: ClientRef
  stopWatching?: () => void
  cleanupListeners?: () => void
}

const terminals = new Map<string, TerminalInstance>()
const pendingWindowCancels = new Map<number, Set<() => void>>()
let counter = 0

export function getDefaultLocalShell(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (p: string) => boolean = existsSync
): string {
  if (platform === 'win32') {
    return env.COMSPEC?.trim() || 'powershell.exe'
  }
  const envShell = env.SHELL?.trim()
  if (envShell && exists(envShell)) return envShell
  const candidates =
    platform === 'darwin'
      ? ['/bin/zsh', '/bin/bash', '/bin/sh']
      : ['/bin/bash', '/bin/zsh', '/bin/sh']
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return envShell || '/bin/sh'
}

export interface CreateTerminalParams {
  cwd?: string
  cols?: number
  rows?: number
  /** 目标运行环境 ID（缺省或 `'host'` 表示本机） */
  runtimeEnvId?: string
  /** 当前项目 ID（远程环境用于挂载项目目录并将初始 cwd 落到挂载点） */
  projectId?: string
  /** 当前会话 ID（无项目临时会话用于生成稳定的挂载键） */
  sessionId?: string
  client: ClientRef
}

function safeTempWorkspaceBase(): string | undefined {
  try {
    return getTempWorkspaceBase()
  } catch {
    return undefined
  }
}

function safeFallbackRemoteHostCwd(sessionId?: string): string {
  const id = sessionId?.trim() || '_terminal'
  try {
    return getTempWorkspace(id)
  } catch {
    return join(tmpdir(), 'shuvix-temp-workspace', id)
  }
}

function attachInstance(terminalId: string, instance: TerminalInstance, client: ClientRef): void {
  terminals.set(terminalId, instance)
  if (client.kind === 'network') {
    instance.stopWatching = onClientGone(client, () => destroyTerminal(terminalId))
  }
}

async function resolveTerminalTarget(params: CreateTerminalParams): Promise<{
  execClient: ExecClient
  argv?: string[]
  cwd?: string
  env?: Record<string, string>
  envLabel: string
}> {
  const { runtimeEnvId, projectId, sessionId, cwd } = params
  const effectiveEnvId = runtimeEnvId?.trim() || HOST_ENVIRONMENT_ID
  if (effectiveEnvId === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
    const execClient = await getLocalExecClient()
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v
    }
    const shell = getDefaultLocalShell()
    if (!env.TERM?.trim()) env.TERM = 'xterm-256color'
    if (process.platform !== 'win32') env.SHELL = shell
    return {
      execClient,
      argv: [shell],
      cwd: cwd || process.env.HOME || '/',
      env,
      envLabel: HOST_ENVIRONMENT_ID
    }
  }

  const env = runtimeEnvStore.get(effectiveEnvId)
  if (!env) {
    throw new Error(`Runtime environment not found: ${effectiveEnvId}`)
  }
  const driver = runtimeDriverRegistry.get(env.kind)
  if (!driver) {
    throw new Error(`Runtime environment "${env.name}" has no registered execution driver`)
  }
  const execClient =
    effectiveEnvId === HOST_ENVIRONMENT_ID
      ? await getDefaultExecClient()
      : await driver.ensureClient(env)
  let hostCwd = cwd?.trim() || ''
  if (!hostCwd && sessionId?.trim()) {
    try {
      const { sessionWorkingDirectory } = await import('./acl/workdir')
      hostCwd = sessionWorkingDirectory(sessionId.trim())
    } catch {
      hostCwd = ''
    }
  }
  if (!hostCwd && projectId?.trim()) {
    try {
      const { projectDao } = await import('../dao/projectDao')
      hostCwd = projectDao.findById(projectId.trim())?.path?.trim() || ''
    } catch {
      hostCwd = ''
    }
  }
  const workspaceMode = driver.workspaceMode ?? workspaceModeOfEnv(env)
  if (!hostCwd) {
    hostCwd =
      workspaceMode === 'native'
        ? execClient.info?.workspace_root || execClient.info?.home_dir || '/'
        : safeFallbackRemoteHostCwd(sessionId)
  }

  let effectiveCwd = hostCwd
  if (workspaceMode === 'mounted') {
    if (!driver.mountWorkspace) {
      throw new Error(`Runtime environment "${env.name}" requires mountWorkspace`)
    }
    const spec = resolveWorkspaceMountSpec({
      hostWorkingDirectory: hostCwd,
      projectId,
      sessionId,
      tempWorkspaceBase: safeTempWorkspaceBase()
    })
    const mounted = await driver.mountWorkspace(env, spec.mountKey, spec.hostPath)
    effectiveCwd = assertMountedGuestWorkspace(mounted, spec.hostPath)
  }

  const remoteShell = execClient.info?.shell?.trim()
  return {
    execClient,
    argv: remoteShell
      ? [remoteShell, '-l']
      : ['/bin/sh', '-c', 'if [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi'],
    cwd: effectiveCwd,
    envLabel: effectiveEnvId
  }
}

/**
 * 创建一个新的终端实例（本机与远程环境走同一套 SEP v1 `pty.open` 路径）。
 */
export async function createTerminal(
  params: CreateTerminalParams
): Promise<{ terminalId: string }> {
  const { cols = 80, rows = 24, client } = params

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

  let handle: PtyHandle
  let envLabel: string = HOST_ENVIRONMENT_ID
  try {
    const target = await resolveTerminalTarget(params)
    envLabel = target.envLabel
    handle = await target.execClient.ptyOpen({
      ...(target.argv ? { argv: target.argv } : {}),
      ...(target.cwd ? { cwd: target.cwd } : {}),
      ...(target.env ? { env: target.env } : {}),
      cols: Math.max(10, Math.min(500, Math.round(cols))),
      rows: Math.max(4, Math.min(200, Math.round(rows)))
    })
  } finally {
    stopEarlyWatch?.()
    unregisterWindowCancel?.()
  }

  if (clientDisconnected || !isClientAlive(client)) {
    void handle.kill().catch(() => undefined)
    throw new Error('Terminal client disconnected while opening execution environment')
  }

  const terminalId = `term_${++counter}_${Date.now()}`
  const instance: TerminalInstance = { handle, client }
  attachInstance(terminalId, instance, client)

  const decoder = new TextDecoder('utf-8')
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

  unsubData = handle.onData((chunk) => {
    if (exited) return
    const data = decoder.decode(chunk, { stream: true })
    if (data) {
      pushTo(client, 'terminal:data', { terminalId, data })
    }
  })

  unsubExit = handle.onExit((ev) => {
    if (exited) return
    exited = true
    const tail = decoder.decode()
    if (tail) {
      pushTo(client, 'terminal:data', { terminalId, data: tail })
    }
    const exitCode = ev.exit_code ?? (ev.signal ? 128 : 0)
    pushTo(client, 'terminal:exit', { terminalId, exitCode })
    if (terminals.get(terminalId) === instance) terminals.delete(terminalId)
    cleanup()
    log.info(`${terminalId} (env=${envLabel}) exited with code ${exitCode}`)
  })

  if (exited) {
    if (terminals.get(terminalId) === instance) terminals.delete(terminalId)
    cleanup()
  }

  log.info(`Created ${terminalId} (env=${envLabel})`)
  return { terminalId }
}

export function writeTerminal(terminalId: string, data: string): void {
  const inst = terminals.get(terminalId)
  if (inst) {
    void inst.handle.write(data).catch(() => undefined)
  }
}

export function resizeTerminal(terminalId: string, cols: number, rows: number): void {
  const inst = terminals.get(terminalId)
  if (inst) {
    void inst.handle
      .resize(
        Math.max(10, Math.min(500, Math.round(cols))),
        Math.max(4, Math.min(200, Math.round(rows)))
      )
      .catch(() => undefined)
  }
}

export function destroyTerminal(terminalId: string): void {
  const inst = terminals.get(terminalId)
  if (inst) {
    void inst.handle.kill().catch(() => undefined)
    terminals.delete(terminalId)
    inst.stopWatching?.()
    inst.cleanupListeners?.()
    log.info(`Destroyed ${terminalId}`)
  }
}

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
      void inst.handle.kill().catch(() => undefined)
      terminals.delete(id)
      inst.cleanupListeners?.()
      log.info(`Destroyed ${id} (window closed)`)
    }
  }
}
