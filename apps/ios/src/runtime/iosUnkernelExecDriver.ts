/**
 * iOS 按需懒启动 Unkernel 执行驱动（零 Node.js）。
 *
 * 编排层（`pi-durable` + `@shuvix/agent-runtime`）完全运行在 WKWebView（Nitro JIT）中；
 * 仅当智能体实际调用运行时工具（bash / read / write / edit / move / delete / ls / grep / glob）
 * 或用户手动预热终端时，才按需启动轻量 Alpine Wasm Linux 并拉起静态二进制
 * `/opt/shuvix/shuvix-execd --stdio`，经 SEP v1 `ExecClient` 执行全部工具调用。
 *
 * 工作目录不变量（与桌面端及未来多端完全统一）：
 *  - 绝不把 Unkernel 内部虚拟盘当作持久化工作目录；
 *  - 每次会话执行或终端打开前，强制通过 `mountWorkspace(mountKey, hostPath)` 将 iOS 原生宿主机
 *    目录（项目目录或临时对话工作区）经 9p 实时挂载到 `/workspace/<mountKey>`。
 */
import {
  autoMemoryMiB,
  bundledBoot,
  bundledKernelUrl,
  checkSupport,
  createKernel,
  F_RO,
  loadKernelModule,
  MemoryFs,
  openDataDisk,
  type BlockDevice,
  type CowDisk,
  type Fs,
  type KernelInstance,
  type Mount,
  type NetBackend,
  type OpfsDisk,
  type Subprocess
} from 'unkernel/web'
import {
  ExecClient,
  createEncryptedDuplex,
  createExecClientUnkernelFs,
  generateExecdPskHex,
  type ByteDuplex
} from '@shuvix/exec-client'
import { GUEST_WORKSPACE_ROOT } from '@shuvix/chat-protocol/sessionWorkspace'
import { iosHostExecdDriver } from '../host/iosHostExecdDriver'
import { createIosNetBackend } from './iosNetBackend'

export type SandboxPhase = 'idle' | 'booting' | 'running' | 'error'

export interface SandboxStatus {
  phase: SandboxPhase
  detail?: string
  error?: string
  mountedProjects?: string[]
}

export interface MountIosWorkspaceOptions {
  readOnly?: boolean
  getHostClient?: () => Promise<ExecClient>
}

interface MountedWorkspaceRecord {
  hostPath: string
  readOnly: boolean
  guestPath: string
  handle: Mount
}

const SAFE_MOUNT_KEY_RE = /^[a-zA-Z0-9_-]{1,128}$/

function createMemoryBlockDevice(bytes: Uint8Array): BlockDevice {
  return {
    size: bytes.byteLength,
    flags: F_RO,
    readOnly: true,
    blockSize: 512,
    read(off: number, views: Uint8Array[]) {
      let cursor = off
      for (const view of views) {
        view.set(bytes.subarray(cursor, cursor + view.byteLength))
        cursor += view.byteLength
      }
    },
    write() {
      throw new Error('Read-only distro image')
    }
  }
}

function createWebSubprocessDuplex(proc: Subprocess, onLog: (line: string) => void): ByteDuplex {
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
        // ignore
      }
    }
    closeListeners.clear()
    dataListeners.clear()
  }

  const writer = proc.stdin.getWriter()

  void (async () => {
    const reader = proc.stdout.getReader()
    try {
      while (!closed) {
        const { value, done } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          for (const fn of dataListeners) {
            try {
              fn(value)
            } catch {
              // ignore
            }
          }
        }
      }
    } catch (err) {
      notifyClose(err instanceof Error ? err.message : String(err))
    } finally {
      notifyClose('shuvix-execd stdout ended')
    }
  })()

  void (async () => {
    const errReader = proc.stderr.getReader()
    const dec = new TextDecoder()
    try {
      while (!closed) {
        const { value, done } = await errReader.read()
        if (done) break
        const text = dec.decode(value, { stream: true }).trim()
        if (text) onLog(`[execd] ${text}`)
      }
    } catch {
      // ignore
    }
  })()

  return {
    async write(chunk: Uint8Array): Promise<void> {
      if (closed) return
      await writer.write(chunk)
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
    async close(): Promise<void> {
      notifyClose('closed by iOS host')
      try {
        await writer.close()
      } catch {
        // ignore
      }
      try {
        await proc.kill?.()
      } catch {
        // ignore
      }
    }
  }
}

export class IosUnkernelExecDriver {
  private vm: KernelInstance | null = null
  private dataDisk: CowDisk | OpfsDisk | null = null
  private netBackend: NetBackend | null = null
  private execdProc: Subprocess | null = null
  private client: ExecClient | null = null
  private booting: Promise<ExecClient> | null = null
  private readonly mountedWorkspaces = new Map<string, MountedWorkspaceRecord>()
  private readonly mountLocks = new Map<string, Promise<string>>()
  private status: SandboxStatus = { phase: 'idle', mountedProjects: [] }
  private readonly listeners = new Set<(status: SandboxStatus) => void>()
  private readonly logListeners = new Set<(line: string) => void>()

  getStatus(): SandboxStatus {
    return {
      ...this.status,
      mountedProjects: [...this.mountedWorkspaces.keys()]
    }
  }

  onStatusChange(listener: (status: SandboxStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onLog(listener: (line: string) => void): () => void {
    this.logListeners.add(listener)
    return () => {
      this.logListeners.delete(listener)
    }
  }

  private emitStatus(status: SandboxStatus): void {
    this.status = {
      ...status,
      mountedProjects: [...this.mountedWorkspaces.keys()]
    }
    const snapshot = this.getStatus()
    for (const fn of this.listeners) {
      try {
        fn(snapshot)
      } catch {
        // ignore
      }
    }
  }

  private emitLog(line: string): void {
    for (const fn of this.logListeners) {
      try {
        fn(line)
      } catch {
        // ignore
      }
    }
  }

  async ensureClient(): Promise<ExecClient> {
    if (this.client && !this.client.isClosed) {
      return this.client
    }
    if (this.booting) {
      return await this.booting
    }
    this.booting = this.bootAndConnect().finally(() => {
      this.booting = null
    })
    return await this.booting
  }

  /**
   * 强制将 iOS 原生宿主机目录通过 9p 挂载到 Unkernel `/workspace/<mountKey>`。
   * 挂载前会先在宿主机确保目录存在；同一 `mountKey` 的宿主路径变化时自动重新挂载。
   */
  async mountWorkspace(
    mountKey: string,
    hostPath: string,
    opts: MountIosWorkspaceOptions = {}
  ): Promise<string> {
    if (!SAFE_MOUNT_KEY_RE.test(mountKey)) {
      throw new Error(`Invalid workspace mountKey: ${mountKey}`)
    }
    const cleanHostPath = hostPath.trim().replace(/\/+$/, '') || '/'
    if (!cleanHostPath.startsWith('/')) {
      throw new Error(`Host workspace path must be absolute: ${hostPath}`)
    }
    const readOnly = opts.readOnly === true
    const getHostClient = opts.getHostClient ?? (() => iosHostExecdDriver.ensureClient())

    const run = async (): Promise<string> => {
      await this.ensureClient()
      if (!this.vm) {
        throw new Error('Unkernel VM is not running after ensureClient')
      }
      const existing = this.mountedWorkspaces.get(mountKey)
      if (existing && existing.hostPath === cleanHostPath && existing.readOnly === readOnly) {
        return existing.guestPath
      }
      if (existing) {
        await existing.handle.unmount().catch(() => undefined)
        this.mountedWorkspaces.delete(mountKey)
      }

      const hostClient = await getHostClient()
      if (typeof hostClient.mkdir === 'function') {
        await hostClient.mkdir(cleanHostPath, { recursive: true })
      }
      const guestPath = `${GUEST_WORKSPACE_ROOT}/${mountKey}`
      const hostFs = createExecClientUnkernelFs(getHostClient, cleanHostPath, { readOnly })
      const handle = await this.vm.mount(guestPath, hostFs as unknown as Fs, { readOnly })
      this.mountedWorkspaces.set(mountKey, {
        hostPath: cleanHostPath,
        readOnly,
        guestPath,
        handle
      })
      this.emitStatus(this.status)
      return guestPath
    }

    const prev = this.mountLocks.get(mountKey)
    const chained = (prev ? prev.then(run, run) : run()).finally(() => {
      if (this.mountLocks.get(mountKey) === chained) {
        this.mountLocks.delete(mountKey)
      }
    })
    this.mountLocks.set(mountKey, chained)
    return await chained
  }

  async unmountWorkspace(mountKey: string): Promise<void> {
    const existing = this.mountedWorkspaces.get(mountKey)
    if (!existing) return
    this.mountedWorkspaces.delete(mountKey)
    await existing.handle.unmount().catch(() => undefined)
    this.emitStatus(this.status)
  }

  private async bootAndConnect(): Promise<ExecClient> {
    try {
      this.emitStatus({ phase: 'booting', detail: '检测 WebAssembly 能力…' })
      const support = await checkSupport()
      if (!support.ok) {
        throw new Error(`当前引擎不支持 Unkernel: ${support.problems.join('; ')}`)
      }

      this.emitStatus({ phase: 'booting', detail: '加载 Alpine 镜像与 shuvix-execd…' })
      const [alpineResp, execdResp, kernelMod] = await Promise.all([
        fetch('/runtime/alpine.erofs'),
        fetch('/runtime/shuvix-execd.bin'),
        loadKernelModule(bundledKernelUrl)
      ])
      if (!alpineResp.ok) throw new Error(`alpine.erofs 加载失败 (${alpineResp.status})`)
      if (!execdResp.ok) throw new Error(`shuvix-execd.bin 加载失败 (${execdResp.status})`)

      const [alpineBytes, execdBytes] = await Promise.all([
        alpineResp.arrayBuffer().then((b) => new Uint8Array(b)),
        execdResp.arrayBuffer().then((b) => new Uint8Array(b))
      ])
      if (
        execdBytes.byteLength < 64 ||
        execdBytes[0] !== 0x7f ||
        execdBytes[1] !== 0x45 ||
        execdBytes[2] !== 0x4c ||
        execdBytes[3] !== 0x46
      ) {
        throw new Error(
          `shuvix-execd.bin 不是合法的 ELF 二进制 (len=${execdBytes.byteLength}, head=${Array.from(execdBytes.subarray(0, 4)).join(',')})`
        )
      }

      const bootMeta = bundledBoot(kernelMod)
      if (!bootMeta.datadisk) {
        throw new Error('unkernel.wasm 缺少内置 datadisk 模板')
      }

      this.emitStatus({ phase: 'booting', detail: '启动轻量 Alpine 执行沙箱（零 Node.js）…' })
      this.dataDisk = await openDataDisk({
        name: 'shuvix-ios-execd-data',
        backend: 'idb',
        size: 512 * 1024 * 1024, // 512 MiB sparse ext4 for ephemeral guest root/pkg state
        template: bootMeta.datadisk,
        log: (line) => this.emitLog(line)
      })

      this.netBackend = createIosNetBackend()
      // 编排层已移出 Unkernel，Guest 只需极少内存（192–256 MiB）
      const recommended = autoMemoryMiB().mib
      const memoryMiB = Math.min(256, Math.max(192, Math.floor(recommended / 2)))
      this.emitLog(`启动 Unkernel 沙箱: ${memoryMiB} MiB (零 Node.js)`)

      this.vm = await createKernel({
        kernel: kernelMod,
        distro: createMemoryBlockDevice(alpineBytes),
        disks: [this.dataDisk],
        memoryMiB,
        net: this.netBackend,
        log: (line) => this.emitLog(line)
      })

      // 将静态二进制直接挂载进 /opt/shuvix（可执行权限）
      const execFs = new MemoryFs()
      execFs.writeFile('/shuvix-execd', execdBytes, { mode: 0o755 })
      await this.vm.mount('/opt/shuvix', execFs, { readOnly: true })
      await this.vm.exec('/bin/sh', ['-c', 'mkdir -p /workspace /data/home'], { user: 'root' })

      const psk = generateExecdPskHex()
      this.execdProc = await this.vm.spawn(
        '/opt/shuvix/shuvix-execd',
        ['--stdio', '--psk-stdin-line'],
        {
          pty: false,
          user: 'root',
          cwd: '/tmp',
          env: {
            HOME: '/data/home',
            PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
          }
        }
      )

      const rawDuplex = createWebSubprocessDuplex(this.execdProc, (line) => this.emitLog(line))
      await rawDuplex.write(new TextEncoder().encode(`${psk}\n`))
      const encryptedDuplex = await createEncryptedDuplex(rawDuplex, psk)
      const client = new ExecClient(encryptedDuplex, { heartbeatIntervalMs: 15_000 })
      client.onClose((reason) => {
        if (this.client === client) {
          this.client = null
          this.emitLog(`shuvix-execd 连接关闭: ${reason}`)
          if (this.status.phase === 'running') {
            this.emitStatus({ phase: 'idle' })
          }
        }
      })

      await client.connect()
      this.client = client
      this.emitStatus({ phase: 'running' })
      return client
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.emitStatus({ phase: 'error', error: msg })
      await this.stop()
      throw err
    }
  }

  async sync(): Promise<void> {
    if (this.vm) {
      await this.vm.sync?.().catch(() => undefined)
    }
  }

  async stop(): Promise<void> {
    const c = this.client
    this.client = null
    if (c && !c.isClosed) {
      await c.shutdown(true).catch(() => undefined)
    }
    for (const mounted of this.mountedWorkspaces.values()) {
      await mounted.handle.unmount().catch(() => undefined)
    }
    this.mountedWorkspaces.clear()
    if (this.execdProc) {
      try {
        this.execdProc.kill?.()
      } catch {
        // ignore
      }
      this.execdProc = null
    }
    if (this.vm) {
      await this.vm.sync?.().catch(() => undefined)
      await this.vm.stop?.().catch(() => undefined)
      this.vm = null
    }
    if (this.dataDisk) {
      await (this.dataDisk as { close?: () => Promise<void> | void }).close?.()
      this.dataDisk = null
    }
    if (this.netBackend) {
      await (this.netBackend as { close?: () => Promise<void> | void }).close?.()
      this.netBackend = null
    }
    if (this.status.phase !== 'error') {
      this.emitStatus({ phase: 'idle' })
    }
  }
}

export const iosUnkernelExecDriver = new IosUnkernelExecDriver()
