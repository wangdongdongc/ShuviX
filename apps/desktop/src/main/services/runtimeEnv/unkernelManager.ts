/**
 * UnkernelManager（SRI v2）—— 管理共享的 `unkernelHost` 子进程并为调用方提供 SEP v1 `ExecClient`。
 *
 * - 零 Node.js 安装/提取：Guest 内只运行静态 Rust `shuvix-execd`（`linux-arm64` musl）；
 * - `ensureClient(env)` 返回已握手的 `ExecClient`，供所有工具（fs/grep/glob/ls/bash）与 PTY 共用。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import {
  DEFAULT_UNKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentPhase,
  type RuntimeEnvironmentReadiness,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { ExecClient, createEncryptedDuplex } from '@shuvix/exec-client'
import { createLogger } from '../../logger'
import { resolveUnkernelExecdPath } from '../../utils/execd/execdBinary'
import { createSocketDuplex } from '../../utils/execd/nodeTransports'
import { getDefaultEnvironmentsDir } from '../../utils/paths'
import { RpcChannel } from './channel'
import {
  runtimeDriverRegistry,
  type RuntimeEnvironmentDriver,
  type RuntimeStatusListener
} from './driver'

const log = createLogger('UnkernelManager')

interface ManagedInstance {
  envId: string
  child: ChildProcess
  controlChannel: RpcChannel
  execClient: ExecClient | null
  booting: Promise<ExecClient> | null
  status: RuntimeEnvironmentStatus
}

interface PrepareState {
  readiness: RuntimeEnvironmentReadiness
  prepareDetail?: string
  prepareError?: string
  promise?: Promise<RuntimeEnvironmentStatus>
}

export class UnkernelManager implements RuntimeEnvironmentDriver {
  readonly kind = 'unkernel' as const
  readonly workspaceMode = 'mounted' as const
  private readonly instances = new Map<string, ManagedInstance>()
  private readonly prepareStates = new Map<string, PrepareState>()
  private readonly listeners = new Set<RuntimeStatusListener>()
  private readonly hostScriptPath: string

  constructor(options?: { hostScriptPath?: string }) {
    this.hostScriptPath = options?.hostScriptPath ?? join(__dirname, 'unkernelHost.js')
  }

  onStatusChange(listener: RuntimeStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private importedImagePath(distro = 'alpine'): string {
    return join(getDefaultEnvironmentsDir(), '_images', 'imported', `${distro}.erofs`)
  }

  private isPreparedOnDisk(envId: string): boolean {
    const envDir = join(getDefaultEnvironmentsDir(), envId)
    return existsSync(join(envDir, 'data.img'))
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

  async importImage(distro: string, sourceFilePath: string): Promise<void> {
    const targetDir = join(getDefaultEnvironmentsDir(), '_images', 'imported')
    mkdirSync(targetDir, { recursive: true })
    const targetPath = this.importedImagePath(distro)
    const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
    copyFileSync(sourceFilePath, tmpPath)
    renameSync(tmpPath, targetPath)
  }

  async prepare(env: RuntimeEnvironment): Promise<RuntimeEnvironmentStatus> {
    if (env.kind !== 'unkernel') {
      throw new Error(`Unsupported runtime environment kind: ${env.kind}`)
    }
    const existing = this.prepareStates.get(env.id)
    if (existing?.promise) return await existing.promise

    const state: PrepareState = { readiness: 'preparing', prepareDetail: 'Starting preparation…' }
    this.prepareStates.set(env.id, state)
    this.notifyListeners(this.getStatus(env.id))

    const run = (async (): Promise<RuntimeEnvironmentStatus> => {
      const envRoot = getDefaultEnvironmentsDir()
      const envDir = join(envRoot, env.id)
      const cacheDir = join(envRoot, '_images')
      mkdirSync(envDir, { recursive: true })
      mkdirSync(cacheDir, { recursive: true })

      const cfg = env.config ?? DEFAULT_UNKERNEL_CONFIG
      const child = spawn(process.execPath, [this.hostScriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      })

      const channel = new RpcChannel({
        writeLine: (line) => {
          if (!child.killed && child.stdin.writable) {
            child.stdin.write(line + '\n')
          }
        }
      })

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => channel.feed(chunk))
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        const msg = chunk.trim()
        if (msg) log.info(`[prepare:${env.id}] ${msg}`)
      })
      child.on('exit', (code, signal) => {
        channel.close(`prepare worker exited (code=${code}, signal=${signal})`)
      })

      channel.onNotify('host.prepareStatus', (raw) => {
        const payload = raw as {
          readiness: RuntimeEnvironmentReadiness
          prepareDetail?: string
          prepareError?: string
        }
        state.readiness = payload.readiness
        state.prepareDetail = payload.prepareDetail
        state.prepareError = payload.prepareError
        this.notifyListeners(this.getStatus(env.id))
      })

      try {
        await channel.call('host.prepare', {
          envId: env.id,
          envDir,
          cacheDir,
          importedImagePath: this.importedImagePath(cfg.distro),
          config: cfg
        })
        state.readiness = 'ready'
        state.prepareDetail = undefined
        state.prepareError = undefined
        const status = this.getStatus(env.id)
        this.notifyListeners(status)
        return status
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        state.readiness = 'error'
        state.prepareError = msg
        const status = this.getStatus(env.id)
        this.notifyListeners(status)
        throw err
      } finally {
        state.promise = undefined
        try {
          child.stdin.end()
        } catch {
          // ignore
        }
        if (!child.killed && child.exitCode === null) {
          child.kill()
        }
      }
    })()

    state.promise = run
    return await run
  }

  getClient(envId: string): ExecClient | undefined {
    const inst = this.instances.get(envId)
    if (!inst || !inst.execClient || inst.execClient.isClosed) return undefined
    return inst.execClient
  }

  runningEnvIds(): string[] {
    const ids: string[] = []
    for (const [id, inst] of this.instances) {
      if (inst.status.phase === 'running' && inst.execClient && !inst.execClient.isClosed) {
        ids.push(id)
      }
    }
    return ids
  }

  async ensureClient(env: RuntimeEnvironment): Promise<ExecClient> {
    if (env.kind !== 'unkernel') {
      throw new Error(`Unsupported runtime environment kind: ${env.kind}`)
    }
    const existing = this.instances.get(env.id)
    if (existing) {
      if (existing.booting) {
        return await existing.booting
      }
      if (
        existing.status.phase === 'running' &&
        existing.execClient &&
        !existing.execClient.isClosed
      ) {
        return existing.execClient
      }
      await this.stop(env.id)
    }

    const envRoot = getDefaultEnvironmentsDir()
    const envDir = join(envRoot, env.id)
    const cacheDir = join(envRoot, '_images')
    mkdirSync(envDir, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })

    const child = spawn(process.execPath, [this.hostScriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })

    const controlChannel = new RpcChannel({
      writeLine: (line) => {
        if (!child.killed && child.stdin.writable) {
          child.stdin.write(line + '\n')
        }
      }
    })

    const inst: ManagedInstance = {
      envId: env.id,
      child,
      controlChannel,
      execClient: null,
      booting: null,
      status: {
        envId: env.id,
        phase: 'booting',
        detail: 'Starting Unkernel host…',
        mountedProjects: []
      }
    }
    this.instances.set(env.id, inst)
    this.emitStatus(inst)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => controlChannel.feed(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      const msg = chunk.trim()
      if (msg) log.info(`[unkernel:${env.id}] ${msg}`)
    })

    controlChannel.onNotify('host.status', (raw) => {
      const payload = raw as {
        phase: RuntimeEnvironmentPhase
        detail?: string
        error?: string
      }
      inst.status = {
        ...inst.status,
        phase: payload.phase,
        detail: payload.detail,
        error: payload.error
      }
      this.emitStatus(inst)
    })

    child.on('exit', (code, signal) => {
      controlChannel.close(`unkernelHost exited (code=${code}, signal=${signal})`)
      void inst.execClient?.close().catch(() => undefined)
      inst.execClient = null
      if (this.instances.get(env.id) === inst) {
        this.instances.delete(env.id)
        const wasRunning = inst.status.phase === 'running'
        inst.status = {
          envId: env.id,
          phase: wasRunning && code !== 0 ? 'error' : 'stopped',
          error:
            wasRunning && code !== 0 ? `Unkernel exited unexpectedly (code=${code})` : undefined,
          mountedProjects: []
        }
        this.emitStatus(inst)
      }
    })

    const cfg = env.config ?? DEFAULT_UNKERNEL_CONFIG
    const execdHostPath = resolveUnkernelExecdPath()

    inst.booting = (async (): Promise<ExecClient> => {
      try {
        const bootRes = await controlChannel.call<{
          ok: boolean
          bridgePort: number
          authToken: string
          psk: string
        }>('host.boot', {
          envId: env.id,
          envDir,
          cacheDir,
          importedImagePath: this.importedImagePath(cfg.distro),
          execdHostPath,
          config: cfg
        })

        const socket = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.createConnection({ host: '127.0.0.1', port: bootRes.bridgePort })
          s.once('connect', () => resolve(s))
          s.once('error', reject)
        })

        const encryptedDuplex = await createEncryptedDuplex(createSocketDuplex(socket), bootRes.psk)
        const execClient = new ExecClient(encryptedDuplex, {
          authToken: bootRes.authToken,
          heartbeatIntervalMs: process.env.VITEST ? 0 : 15_000
        })
        await execClient.connect()
        inst.execClient = execClient
        inst.status = { ...inst.status, phase: 'running', detail: undefined, error: undefined }
        this.emitStatus(inst)
        return execClient
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        inst.status = { ...inst.status, phase: 'error', error: msg }
        this.emitStatus(inst)
        await this.stop(env.id)
        throw err
      } finally {
        inst.booting = null
      }
    })()

    return await inst.booting
  }

  async mountWorkspace(
    env: RuntimeEnvironment,
    mountKey: string,
    hostPath: string
  ): Promise<string> {
    const cfg = env.config ?? DEFAULT_UNKERNEL_CONFIG
    await this.ensureClient(env)
    const inst = this.instances.get(env.id)
    if (!inst) {
      throw new Error(`Unkernel instance "${env.id}" is not running after ensureClient`)
    }
    const res = await inst.controlChannel.call<{ guestPath: string }>('host.mountProject', {
      projectId: mountKey,
      hostPath,
      readOnly: cfg.mountMode === 'ro'
    })
    if (!inst.status.mountedProjects.includes(mountKey)) {
      inst.status.mountedProjects.push(mountKey)
      this.emitStatus(inst)
    }
    return res.guestPath
  }

  async unmountWorkspace(envId: string, mountKey: string): Promise<void> {
    const inst = this.instances.get(envId)
    if (!inst || inst.controlChannel.isClosed) return
    await inst.controlChannel
      .call('host.unmountProject', { projectId: mountKey })
      .catch(() => undefined)
    inst.status.mountedProjects = inst.status.mountedProjects.filter((id) => id !== mountKey)
    this.emitStatus(inst)
  }

  async stop(envId: string): Promise<void> {
    const inst = this.instances.get(envId)
    if (!inst) return
    this.instances.delete(envId)
    try {
      if (inst.execClient && !inst.execClient.isClosed) {
        await inst.execClient.shutdown(true).catch(() => undefined)
      }
      if (!inst.controlChannel.isClosed) {
        await Promise.race([
          inst.controlChannel.call('host.stop'),
          new Promise((r) => setTimeout(r, 3000))
        ])
      }
    } catch {
      // ignore
    }
    inst.controlChannel.close('stopped')
    if (!inst.child.killed && inst.child.exitCode === null) {
      inst.child.kill()
    }
    this.notifyListeners(this.getStatus(envId))
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.instances.keys()].map((id) => this.stop(id)))
  }

  private emitStatus(inst: ManagedInstance): void {
    this.notifyListeners(this.getStatus(inst.envId))
  }

  private notifyListeners(status: RuntimeEnvironmentStatus): void {
    for (const listener of this.listeners) {
      try {
        listener(status)
      } catch {
        // ignore listener errors
      }
    }
  }
}

export const unkernelManager = new UnkernelManager()
runtimeDriverRegistry.register(unkernelManager)
