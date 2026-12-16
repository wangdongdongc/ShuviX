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
import { isNativeIosApp, startIosLoopbackBridge, type LoopbackBridgeHandle } from './iosLoopback'
import { createIosNetBackend } from './iosNetBackend'

export type BootPhase =
  | 'checking'
  | 'loading-assets'
  | 'booting-kernel'
  | 'installing-node'
  | 'extracting-app'
  | 'starting-server'
  | 'ready'
  | 'error'

export interface LaunchProgress {
  phase: BootPhase
  message: string
}

const GUEST_PORT = 7766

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

export class HeadlessLauncher {
  private vm: KernelInstance | null = null
  private dataDisk: CowDisk | OpfsDisk | null = null
  private netBackend: NetBackend | null = null
  private serverProc: Subprocess | null = null
  private loopback: LoopbackBridgeHandle | null = null
  private visibilityHandler: (() => void) | null = null
  private resuming = false
  private logSink: (line: string) => void = () => {}

  async start(callbacks: {
    onProgress: (progress: LaunchProgress) => void
    onLog: (line: string) => void
  }): Promise<{ url: string }> {
    const { onProgress, onLog } = callbacks
    const progress = (phase: BootPhase, message: string) => {
      onProgress({ phase, message })
      onLog(message)
    }

    progress('checking', '检测 WebAssembly JSPI 与设备能力…')
    const support = await checkSupport()
    if (!support.ok) {
      throw new Error(`当前引擎不支持 unkernel: ${support.problems.join('; ')}`)
    }
    if (!isNativeIosApp()) {
      throw new Error('完整 Headless 模式需要在 iOS 原生 App 内运行（依赖原生 TCP/Loopback 桥接）')
    }

    progress('loading-assets', '加载 Alpine Linux 镜像与 ShuviX 运行时包…')
    const [alpineResp, bundleResp, metaResp, kernelMod] = await Promise.all([
      fetch('/runtime/alpine.erofs'),
      fetch('/runtime/shuvix-headless.tar.gz'),
      fetch('/runtime/bundle-meta.json'),
      loadKernelModule(bundledKernelUrl)
    ])
    if (!alpineResp.ok) throw new Error(`alpine.erofs 加载失败 (${alpineResp.status})`)
    if (!bundleResp.ok) throw new Error(`shuvix-headless.tar.gz 加载失败 (${bundleResp.status})`)
    if (!metaResp.ok) throw new Error(`bundle-meta.json 加载失败 (${metaResp.status})`)

    const [alpineBytes, bundleBytes, meta] = await Promise.all([
      alpineResp.arrayBuffer().then((b) => new Uint8Array(b)),
      bundleResp.arrayBuffer().then((b) => new Uint8Array(b)),
      metaResp.json() as Promise<{ version: string; bytes: number }>
    ])

    const bootMeta = bundledBoot(kernelMod)
    if (!bootMeta.datadisk) {
      throw new Error('unkernel.wasm 缺少内置 datadisk 模板')
    }

    progress('booting-kernel', '打开持久化数据盘并启动 Alpine Linux 内核…')
    this.dataDisk = await openDataDisk({
      name: 'shuvix-ios-headless-data',
      backend: 'idb',
      size: 1024 * 1024 * 1024, // 1 GiB sparse ext4
      template: bootMeta.datadisk,
      log: onLog
    })

    this.netBackend = createIosNetBackend()
    const recommended = autoMemoryMiB().mib
    const memoryMiB = Math.min(512, Math.max(384, recommended))
    onLog(`分配 Guest 内存: ${memoryMiB} MiB (推荐 ${recommended} MiB)`)

    this.vm = await createKernel({
      kernel: kernelMod,
      distro: createMemoryBlockDevice(alpineBytes),
      disks: [this.dataDisk],
      memoryMiB,
      net: this.netBackend,
      log: onLog
    })

    // Mount the compressed headless bundle read-only at /opt/shuvix-bundle
    const bundleFs = new MemoryFs({
      'shuvix-headless.tar.gz': bundleBytes
    })
    await this.vm.mount('/opt/shuvix-bundle', bundleFs, { readOnly: true })

    // 1. Install Alpine nodejs once into the persistent /data overlay
    const nodeCheck = await this.vm.exec('/bin/sh', ['-c', 'test -x /usr/bin/node && node -v'], {
      encoding: 'utf8'
    })
    if (nodeCheck.exitCode !== 0) {
      progress('installing-node', '首次运行：正在 Alpine 内安装 Node.js（仅首次需要联网）…')
      const apkRes = await this.vm.exec(
        '/bin/sh',
        ['-c', 'apk update && apk add --no-cache nodejs'],
        { encoding: 'utf8', user: 'root' }
      )
      if (apkRes.stdout.trim()) onLog(apkRes.stdout.trim().slice(-600))
      if (apkRes.exitCode !== 0) {
        throw new Error(`apk add nodejs 失败 (exit=${apkRes.exitCode}): ${apkRes.stderr}`)
      }
      await this.vm.sync()
    } else {
      onLog(`已检测到持久化 Node.js: ${nodeCheck.stdout.trim()}`)
    }

    // 2. Extract / update /data/app when bundle version changes
    const verCheck = await this.vm.exec(
      '/bin/sh',
      ['-c', 'cat /data/app/.version 2>/dev/null || true'],
      {
        encoding: 'utf8'
      }
    )
    if (verCheck.stdout.trim() !== meta.version) {
      progress('extracting-app', `解压 ShuviX 运行时 (${meta.version}) 到持久盘…`)
      const extractCmd = [
        'mkdir -p /data/app /data/home /data/shuvix',
        'rm -rf /data/app/main /data/app/renderer /data/app/resources',
        'tar -xzf /opt/shuvix-bundle/shuvix-headless.tar.gz -C /data/app',
        `printf '%s' '${meta.version}' > /data/app/.version`
      ].join(' && ')
      const exRes = await this.vm.exec('/bin/sh', ['-c', extractCmd], {
        encoding: 'utf8',
        user: 'root'
      })
      if (exRes.exitCode !== 0) {
        throw new Error(`解压 ShuviX 失败: ${exRes.stderr}`)
      }
      await this.vm.sync()
    } else {
      onLog(`ShuviX 运行时版本已是最新 (${meta.version})`)
    }

    // 3. Start ShuviX headless server inside Alpine Linux
    this.logSink = onLog
    progress('starting-server', '正在启动 ShuviX Headless 后端服务…')
    await this.spawnHeadlessServer()
    await this.waitForServerReady(90_000)

    // 5. Bridge iOS 127.0.0.1:7766 -> Guest 127.0.0.1:7766
    this.loopback = await startIosLoopbackBridge(this.vm, GUEST_PORT)
    this.installForegroundRecovery()
    progress('ready', `ShuviX 已就绪 (${this.loopback.url})`)
    return { url: this.loopback.url }
  }

  private async spawnHeadlessServer(): Promise<void> {
    if (!this.vm) throw new Error('Kernel not running')
    this.serverProc = await this.vm.spawn(
      '/usr/bin/node',
      ['--jitless', '/data/app/main/index.cjs', '--headless', '--port', String(GUEST_PORT)],
      {
        pty: false,
        user: 'root',
        cwd: '/data/home',
        env: {
          HOME: '/data/home',
          SHUVIX_DATA_DIR: '/data/shuvix',
          SHUVIX_USER_DATA_DIR: '/data/shuvix/userData',
          SHUVIX_RESOURCES_PATH: '/data/app/resources',
          NODE_ENV: 'production'
        }
      }
    )

    const proc = this.serverProc
    const decoder = new TextDecoder()
    void (async () => {
      const reader = proc.stdout.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const text = decoder.decode(value, { stream: true }).trim()
          if (text) this.logSink(`[shuvix] ${text}`)
        }
      } catch {
        // ignore
      }
    })()
    void (async () => {
      const reader = proc.stderr.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const text = decoder.decode(value, { stream: true }).trim()
          if (text) this.logSink(`[shuvix:err] ${text}`)
        }
      } catch {
        // ignore
      }
    })()
  }

  private async waitForServerReady(timeoutMs: number): Promise<void> {
    if (!this.vm) throw new Error('Kernel not running')
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const resp = await this.vm.fetch(`http://127.0.0.1:${GUEST_PORT}/`)
        if (resp.ok) return
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    throw new Error(`等待 ShuviX Headless 服务就绪超时（${Math.round(timeoutMs / 1000)}s）`)
  }

  private installForegroundRecovery(): void {
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
    }
    this.visibilityHandler = () => {
      if (document.visibilityState !== 'visible') return
      void this.recoverOnForeground()
    }
    document.addEventListener('visibilitychange', this.visibilityHandler)
  }

  private async recoverOnForeground(): Promise<void> {
    if (this.resuming || !this.vm || !this.loopback) return
    this.resuming = true
    try {
      await this.loopback.ensureListening().catch(() => false)
      let alive = false
      try {
        const resp = await this.vm.fetch(`http://127.0.0.1:${GUEST_PORT}/`)
        alive = resp.ok
      } catch {
        alive = false
      }
      if (!alive) {
        this.logSink('切回前台检测到后端未响应，正在自动拉起 ShuviX 服务…')
        await this.spawnHeadlessServer()
        await this.waitForServerReady(30_000)
        await this.loopback.ensureListening().catch(() => false)
      }
    } catch (err) {
      this.logSink(`前台恢复检查失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.resuming = false
    }
  }

  async stop(): Promise<void> {
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = null
    }
    if (this.loopback) {
      await this.loopback.stop().catch(() => {})
      this.loopback = null
    }
    if (this.serverProc) {
      try {
        this.serverProc.kill('SIGTERM')
      } catch {
        // ignore
      }
      this.serverProc = null
    }
    if (this.vm) {
      await this.vm.sync().catch(() => {})
      await this.vm.stop().catch(() => {})
      this.vm = null
    }
    if (this.netBackend) {
      this.netBackend.close?.()
      this.netBackend = null
    }
    if (this.dataDisk) {
      try {
        if ('close' in this.dataDisk && typeof this.dataDisk.close === 'function') {
          this.dataDisk.close()
        }
      } catch {
        // ignore
      }
      this.dataDisk = null
    }
  }
}
