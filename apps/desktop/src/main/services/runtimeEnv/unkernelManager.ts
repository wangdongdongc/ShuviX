/**
 * UnkernelManager —— 按“运行环境”管理共享的 `unkernelHost` 子进程（`ELECTRON_RUN_AS_NODE=1`）。
 *
 * - 每个自定义 Unkernel 环境最多对应一个活跃实例，供绑定该环境的多个会话共享；
 * - 追踪实时状态（stopped / downloading / booting / running / error），并支持订阅变更；
 * - 上层业务（宿主机大模型代理、模式 B SQLite 存储代理、知识库、资料库、MCP 代理）通过
 *   `setCapabilityBridge` 注入，避免内聚子目录反向依赖平铺服务。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentPhase,
  type RuntimeEnvironmentReadiness,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { getDefaultEnvironmentsDir } from '../../utils/paths'
import { createLogger } from '../../logger'
import { RpcChannel } from './channel'
import {
  runtimeDriverRegistry,
  type HostCapabilityBridge,
  type RuntimeEnvironmentDriver,
  type RuntimeStatusListener,
  type RuntimeTerminalHandle,
  type RuntimeTerminalOpenOptions
} from './driver'

export type { HostCapabilityBridge }

const log = createLogger('UnkernelManager')

interface PtySubscription {
  dataListeners: Set<(data: string) => void>
  exitListeners: Set<(info: { exitCode: number }) => void>
  pendingData: string[]
  exited?: { exitCode: number }
}

interface ManagedInstance {
  envId: string
  child: ChildProcess
  channel: RpcChannel
  booting: Promise<void> | null
  status: RuntimeEnvironmentStatus
  ptys: Map<string, PtySubscription>
}

interface PrepareState {
  readiness: RuntimeEnvironmentReadiness
  prepareDetail?: string
  prepareError?: string
  promise?: Promise<RuntimeEnvironmentStatus>
}

export class UnkernelManager implements RuntimeEnvironmentDriver {
  readonly kind = 'unikernel' as const
  private readonly instances = new Map<string, ManagedInstance>()
  private readonly prepareStates = new Map<string, PrepareState>()
  private readonly listeners = new Set<RuntimeStatusListener>()
  private bridge: HostCapabilityBridge | null = null
  private readonly hostScriptPath: string
  private readonly runtimeDir: string
  private readonly workerFile: string

  constructor(options?: { hostScriptPath?: string; runtimeDir?: string; workerFile?: string }) {
    this.hostScriptPath = options?.hostScriptPath ?? join(__dirname, 'unkernelHost.js')
    this.runtimeDir = options?.runtimeDir ?? __dirname
    this.workerFile = options?.workerFile ?? 'guestRuntimeWorker.js'
  }

  setCapabilityBridge(bridge: HostCapabilityBridge): void {
    this.bridge = bridge
  }

  onStatusChange(listener: RuntimeStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private runtimeBaseDir(): string {
    return join(getDefaultEnvironmentsDir(), '_runtime')
  }

  private importedImagePath(distro = 'alpine'): string {
    return join(getDefaultEnvironmentsDir(), '_images', 'imported', `${distro}.erofs`)
  }

  private isPreparedOnDisk(envId: string): boolean {
    const envRoot = getDefaultEnvironmentsDir()
    const envDir = join(envRoot, envId)
    if (!existsSync(join(envDir, 'data.img'))) return false
    const markerPath = join(envDir, '.provisioned')
    if (existsSync(markerPath)) {
      try {
        const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { runtimeKey?: string }
        if (parsed.runtimeKey) {
          const dir = join(this.runtimeBaseDir(), parsed.runtimeKey)
          return existsSync(join(dir, '.ready')) && existsSync(join(dir, 'bin', 'node'))
        }
      } catch {
        // 旧版纯时间戳格式：要求重新准备以生成带版本指纹的隔离运行时
        return false
      }
      return false
    }
    return true
  }

  getStatus(envId: string): RuntimeEnvironmentStatus {
    if (envId === HOST_ENVIRONMENT_ID) {
      return { envId, phase: 'running', readiness: 'ready', mountedProjects: [] }
    }
    const prep = this.prepareStates.get(envId)
    const readiness: RuntimeEnvironmentReadiness =
      prep?.readiness ?? (this.isPreparedOnDisk(envId) ? 'ready' : 'unprepared')
    const inst = this.instances.get(envId)
    if (!inst) {
      return {
        envId,
        phase: 'stopped',
        readiness,
        ...(prep?.prepareDetail ? { prepareDetail: prep.prepareDetail } : {}),
        ...(prep?.prepareError ? { prepareError: prep.prepareError } : {}),
        mountedProjects: []
      }
    }
    return {
      ...inst.status,
      readiness,
      ...(prep?.prepareDetail ? { prepareDetail: prep.prepareDetail } : {}),
      ...(prep?.prepareError ? { prepareError: prep.prepareError } : {}),
      mountedProjects: [...inst.status.mountedProjects]
    }
  }

  /** 离线导入本地 `.erofs` 镜像（供网络受限用户绕过 GitHub Releases 下载） */
  async importImage(distro: string, sourceFilePath: string): Promise<void> {
    const targetDir = join(getDefaultEnvironmentsDir(), '_images', 'imported')
    mkdirSync(targetDir, { recursive: true })
    const targetPath = this.importedImagePath(distro)
    const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
    copyFileSync(sourceFilePath, tmpPath)
    renameSync(tmpPath, targetPath)
  }

  /**
   * 准备阶段（在设置页执行，不常驻运行）：
   * 1. 下载或复用本地导入的 distro `.erofs` 镜像；
   * 2. 全局一次性提取隔离的 Linux arm64 Node 运行时到 `_runtime/alpine-arm64/`；
   * 3. 初始化当前环境的纯净 `data.img`。
   */
  async prepare(env: RuntimeEnvironment): Promise<RuntimeEnvironmentStatus> {
    if (env.kind !== 'unikernel') {
      throw new Error(`Environment ${env.id} is not a unikernel environment`)
    }
    const existing = this.prepareStates.get(env.id)
    if (existing?.promise) return await existing.promise

    const state: PrepareState = {
      readiness: 'preparing',
      prepareDetail: 'Preparing runtime environment…'
    }
    this.prepareStates.set(env.id, state)
    this.emit(this.getStatus(env.id))

    const run = (async (): Promise<RuntimeEnvironmentStatus> => {
      const child = spawn(process.execPath, [this.hostScriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1'
        }
      })
      const channel = new RpcChannel({
        writeLine: (line) => {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.write(line + '\n')
          }
        }
      })
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => channel.feed(chunk))
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (line.trim()) log.info(`[unkernel-prepare:${env.id}] ${line}`)
        }
      })
      channel.onNotify('host.prepareStatus', (raw) => {
        const s = raw as {
          envId?: string
          readiness: RuntimeEnvironmentReadiness
          prepareDetail?: string
          prepareError?: string
        }
        state.readiness = s.readiness
        state.prepareDetail = s.prepareDetail
        state.prepareError = s.prepareError
        this.emit(this.getStatus(env.id))
      })

      const envRoot = getDefaultEnvironmentsDir()
      const cfg = env.config ?? DEFAULT_UNIKERNEL_CONFIG
      try {
        await channel.call('host.prepare', {
          envId: env.id,
          envDir: join(envRoot, env.id),
          cacheDir: join(envRoot, '_images'),
          runtimeBaseDir: this.runtimeBaseDir(),
          importedImagePath: this.importedImagePath(cfg.distro),
          config: cfg
        })
        state.readiness = 'ready'
        state.prepareDetail = undefined
        state.prepareError = undefined
      } catch (err) {
        state.readiness = 'error'
        state.prepareDetail = undefined
        state.prepareError = err instanceof Error ? err.message : String(err)
      } finally {
        state.promise = undefined
        channel.close('prepare finished')
        try {
          child.stdin?.end()
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
      const finalStatus = this.getStatus(env.id)
      this.emit(finalStatus)
      return finalStatus
    })()

    state.promise = run
    return await run
  }

  listStatuses(envIds: string[]): Record<string, RuntimeEnvironmentStatus> {
    const out: Record<string, RuntimeEnvironmentStatus> = {}
    for (const id of envIds) out[id] = this.getStatus(id)
    return out
  }

  /** 返回当前处于运行态且通道已就绪的 Unkernel 环境 ID（只读，从不启动） */
  runningEnvIds(): string[] {
    const ids: string[] = []
    for (const [id, inst] of this.instances) {
      if (inst.status.phase === 'running' && !inst.channel.isClosed) {
        ids.push(id)
      }
    }
    return ids
  }

  /** 获取已运行环境的通道（未运行时返回 undefined，从不启动） */
  getChannel(envId: string): RpcChannel | undefined {
    const inst = this.instances.get(envId)
    if (!inst || inst.status.phase !== 'running' || inst.channel.isClosed) return undefined
    return inst.channel
  }

  async ensureRunning(env: RuntimeEnvironment): Promise<RpcChannel> {
    if (env.kind !== 'unikernel') {
      throw new Error(`Environment ${env.id} is not a unikernel environment`)
    }
    const existing = this.instances.get(env.id)
    if (existing) {
      if (existing.booting) await existing.booting
      if (!existing.channel.isClosed && existing.status.phase === 'running') {
        return existing.channel
      }
      await this.stop(env.id)
    }

    const child = spawn(process.execPath, [this.hostScriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1'
      }
    })

    const channel = new RpcChannel({
      writeLine: (line) => {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write(line + '\n')
        }
      }
    })

    const inst: ManagedInstance = {
      envId: env.id,
      child,
      channel,
      booting: null,
      status: { envId: env.id, phase: 'booting', mountedProjects: [] },
      ptys: new Map()
    }
    this.instances.set(env.id, inst)
    this.emit(inst.status)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => channel.feed(chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) log.info(`[unkernel:${env.id}] ${line}`)
      }
    })

    channel.onNotify('host.status', (raw) => {
      const s = raw as {
        envId?: string
        phase: RuntimeEnvironmentPhase
        detail?: string
        error?: string
      }
      inst.status = {
        ...inst.status,
        phase: s.phase,
        detail: s.detail,
        error: s.error,
        startedAt:
          s.phase === 'running' ? (inst.status.startedAt ?? Date.now()) : inst.status.startedAt
      }
      this.emit(inst.status)
    })

    channel.onNotify('host.ptyData', (raw) => {
      const { ptyId, data } = raw as { ptyId?: string; data?: string }
      if (!ptyId || typeof data !== 'string') return
      const sub = inst.ptys.get(ptyId)
      if (!sub) return
      if (sub.dataListeners.size === 0) {
        sub.pendingData.push(data)
        return
      }
      for (const listener of sub.dataListeners) {
        try {
          listener(data)
        } catch {
          // ignore
        }
      }
    })

    channel.onNotify('host.ptyExit', (raw) => {
      const { ptyId, exitCode } = raw as { ptyId?: string; exitCode?: number }
      if (!ptyId) return
      const sub = inst.ptys.get(ptyId)
      if (!sub || sub.exited) return
      inst.ptys.delete(ptyId)
      const info = { exitCode: typeof exitCode === 'number' ? exitCode : 0 }
      sub.exited = info
      for (const listener of sub.exitListeners) {
        try {
          listener(info)
        } catch {
          // ignore
        }
      }
    })

    channel.onFallbackRequest((method, params) => {
      if (!this.bridge) {
        return Promise.reject(new Error(`Host capability bridge not ready (${method})`))
      }
      return this.bridge.handleRequest(env.id, method, params)
    })

    channel.onFallbackStreamRequest((method, params, emit) => {
      if (!this.bridge) {
        return Promise.reject(new Error(`Host capability bridge not ready (${method})`))
      }
      return this.bridge.handleStream(env.id, method, params, emit)
    })

    channel.onFallbackNotify((method, params) => {
      this.bridge?.handleNotify?.(env.id, method, params)
    })

    child.on('exit', (code, signal) => {
      channel.close(`unkernelHost exited (code=${code}, signal=${signal})`)
      this.flushInstancePtysOnExit(inst, code ?? 0)
      if (this.instances.get(env.id) === inst) {
        this.instances.delete(env.id)
        const failed = code !== 0 && code !== null && inst.status.phase !== 'stopped'
        this.emit({
          envId: env.id,
          phase: failed ? 'error' : 'stopped',
          error: failed ? `Process exited with code ${code}` : undefined,
          mountedProjects: []
        })
      }
    })

    const envRoot = getDefaultEnvironmentsDir()
    const cfg = env.config ?? DEFAULT_UNIKERNEL_CONFIG
    // 若尚未准备（例如手动删了缓存），先完成准备再启动
    if (!this.isPreparedOnDisk(env.id)) {
      const prepStatus = await this.prepare(env)
      if (prepStatus.readiness !== 'ready') {
        throw new Error(prepStatus.prepareError || 'Runtime environment is not prepared')
      }
    }
    const bootPromise = channel
      .call('host.boot', {
        envId: env.id,
        envDir: join(envRoot, env.id),
        cacheDir: join(envRoot, '_images'),
        runtimeBaseDir: this.runtimeBaseDir(),
        importedImagePath: this.importedImagePath(cfg.distro),
        runtimeDir: this.runtimeDir,
        workerFile: this.workerFile,
        config: cfg
      })
      .then(() => {
        inst.booting = null
        inst.status = {
          ...inst.status,
          phase: 'running',
          detail: undefined,
          error: undefined,
          startedAt: inst.status.startedAt ?? Date.now()
        }
        this.emit(inst.status)
      })
      .catch((err: unknown) => {
        inst.booting = null
        const msg = err instanceof Error ? err.message : String(err)
        inst.status = {
          envId: env.id,
          phase: 'error',
          error: msg,
          mountedProjects: []
        }
        this.emit(inst.status)
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        if (this.instances.get(env.id) === inst) {
          this.instances.delete(env.id)
        }
        throw err
      })

    inst.booting = bootPromise
    await bootPromise
    return channel
  }

  async mountWorkspace(
    env: RuntimeEnvironment,
    projectId: string,
    hostPath: string
  ): Promise<string | null> {
    return (await this.mountProject(env, projectId, hostPath)) ?? null
  }

  async unmountWorkspace(envId: string, projectId: string): Promise<void> {
    const inst = this.instances.get(envId)
    if (!inst || inst.channel.isClosed) return
    await inst.channel.call('host.unmountProject', { projectId }).catch(() => undefined)
    inst.status = {
      ...inst.status,
      mountedProjects: inst.status.mountedProjects.filter((id) => id !== projectId)
    }
    this.emit(inst.status)
  }

  async mountProject(
    env: RuntimeEnvironment,
    projectId: string,
    hostPath: string
  ): Promise<string | undefined> {
    const mode = env.config?.mountMode ?? DEFAULT_UNIKERNEL_CONFIG.mountMode
    if (mode === 'none') return undefined
    const channel = await this.ensureRunning(env)
    const res = await channel.call<{ guestPath: string }>('host.mountProject', {
      projectId,
      hostPath,
      readOnly: mode === 'ro'
    })
    const inst = this.instances.get(env.id)
    if (inst && !inst.status.mountedProjects.includes(projectId)) {
      inst.status.mountedProjects.push(projectId)
      this.emit(inst.status)
    }
    return res.guestPath
  }

  async openTerminal(
    env: RuntimeEnvironment,
    options: RuntimeTerminalOpenOptions
  ): Promise<RuntimeTerminalHandle> {
    if (env.kind !== 'unikernel') {
      throw new Error(`Environment ${env.id} is not a unikernel environment`)
    }
    const channel = await this.ensureRunning(env)
    const inst = this.instances.get(env.id)
    if (!inst) {
      throw new Error(`Unkernel instance ${env.id} is not available`)
    }

    let guestCwd = options.cwd
    if (options.projectId && options.hostProjectPath) {
      const mounted = await this.mountWorkspace(env, options.projectId, options.hostProjectPath)
      if (mounted) {
        guestCwd = mounted
      }
    }

    const ptyId = `uk_pty_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const sub: PtySubscription = {
      dataListeners: new Set(),
      exitListeners: new Set(),
      pendingData: []
    }
    inst.ptys.set(ptyId, sub)

    try {
      await channel.call<{ ptyId: string }>('host.ptyOpen', {
        ptyId,
        cols: options.cols,
        rows: options.rows,
        ...(guestCwd ? { cwd: guestCwd } : {})
      })
    } catch (err) {
      inst.ptys.delete(ptyId)
      throw err
    }

    let closed = false
    return {
      write: (data: string) => {
        if (closed || sub.exited || channel.isClosed) return
        channel.notify('host.ptyWrite', { ptyId, data })
      },
      resize: (cols: number, rows: number) => {
        if (closed || sub.exited || channel.isClosed) return
        channel.notify('host.ptyResize', { ptyId, cols, rows })
      },
      kill: () => {
        if (closed) return
        closed = true
        inst.ptys.delete(ptyId)
        if (!channel.isClosed) {
          channel.notify('host.ptyClose', { ptyId })
        }
      },
      onData: (listener: (data: string) => void) => {
        sub.dataListeners.add(listener)
        if (sub.pendingData.length > 0) {
          const queued = sub.pendingData.splice(0)
          for (const chunk of queued) {
            try {
              listener(chunk)
            } catch {
              // ignore
            }
          }
        }
        return () => {
          sub.dataListeners.delete(listener)
        }
      },
      onExit: (listener: (info: { exitCode: number }) => void) => {
        if (sub.exited) {
          try {
            listener(sub.exited)
          } catch {
            // ignore
          }
          return () => {}
        }
        sub.exitListeners.add(listener)
        return () => {
          sub.exitListeners.delete(listener)
        }
      }
    }
  }

  private flushInstancePtysOnExit(inst: ManagedInstance, exitCode: number): void {
    const entries = [...inst.ptys.entries()]
    inst.ptys.clear()
    for (const [, sub] of entries) {
      if (sub.exited) continue
      const info = { exitCode }
      sub.exited = info
      for (const listener of sub.exitListeners) {
        try {
          listener(info)
        } catch {
          // ignore
        }
      }
    }
  }

  async stop(envId: string): Promise<void> {
    const inst = this.instances.get(envId)
    if (!inst) return
    inst.status = { envId, phase: 'stopped', mountedProjects: [] }
    this.flushInstancePtysOnExit(inst, 0)
    try {
      if (!inst.channel.isClosed) {
        await Promise.race([
          inst.channel.call('host.stop', {}),
          new Promise((resolve) => setTimeout(resolve, 3000))
        ])
      }
    } catch {
      // ignore
    }
    try {
      inst.child.kill('SIGTERM')
    } catch {
      // ignore
    }
    inst.channel.close('Stopped by user')
    this.instances.delete(envId)
    this.emit({ envId, phase: 'stopped', mountedProjects: [] })
  }

  async stopAll(): Promise<void> {
    const ids = [...this.instances.keys()]
    await Promise.all(ids.map((id) => this.stop(id)))
  }

  private emit(status: RuntimeEnvironmentStatus): void {
    const snap: RuntimeEnvironmentStatus = {
      ...status,
      mountedProjects: [...status.mountedProjects]
    }
    for (const l of this.listeners) {
      try {
        l(snap)
      } catch {
        // ignore listener errors
      }
    }
  }
}

export const unkernelManager = new UnkernelManager()
runtimeDriverRegistry.register(unkernelManager)
