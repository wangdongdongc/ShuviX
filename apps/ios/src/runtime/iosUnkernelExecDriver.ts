/**
 * iOS 按需懒启动 Unkernel 执行驱动（零 Node.js）。
 *
 * 编排层（`pi-durable` + `@shuvix/agent-runtime`）完全运行在 WKWebView（Nitro JIT）中；
 * 仅当智能体实际调用运行时工具（bash / read / write / edit / move / delete / ls / grep / glob）
 * 或用户手动预热终端时，才按需启动轻量 Alpine Wasm Linux 并拉起 1.88 MiB 静态二进制
 * `/opt/shuvix/shuvix-execd --stdio`，经 SEP v1 `ExecClient` 执行全部工具调用。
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
  type KernelInstance,
  type NetBackend,
  type OpfsDisk,
  type Subprocess
} from 'unkernel/web'
import {
  ExecClient,
  createEncryptedDuplex,
  generateExecdPskHex,
  type ByteDuplex
} from '@shuvix/exec-client'
import { createIosNetBackend } from './iosNetBackend'

export type SandboxPhase = 'idle' | 'booting' | 'running' | 'error'

export interface SandboxStatus {
  phase: SandboxPhase
  detail?: string
  error?: string
}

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
  private status: SandboxStatus = { phase: 'idle' }
  private readonly listeners = new Set<(status: SandboxStatus) => void>()
  private readonly logListeners = new Set<(line: string) => void>()

  getStatus(): SandboxStatus {
    return this.status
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
    this.status = status
    for (const fn of this.listeners) {
      try {
        fn(status)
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
        size: 512 * 1024 * 1024, // 512 MiB sparse ext4 for user workspace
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

      // 将 1.88 MiB 静态二进制直接挂载进 /opt/shuvix（可执行权限）
      const execFs = new MemoryFs()
      execFs.writeFile('/shuvix-execd', execdBytes, { mode: 0o755 })
      await this.vm.mount('/opt/shuvix', execFs, { readOnly: true })
      await this.vm.exec('/bin/sh', ['-c', 'mkdir -p /data/workspace /data/home'], { user: 'root' })

      const psk = generateExecdPskHex()
      this.execdProc = await this.vm.spawn(
        '/opt/shuvix/shuvix-execd',
        ['--stdio', '--psk-stdin-line'],
        {
          pty: false,
          user: 'root',
          cwd: '/data/workspace',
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
