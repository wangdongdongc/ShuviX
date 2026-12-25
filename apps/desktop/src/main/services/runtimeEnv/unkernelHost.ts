/**
 * unkernelHost —— 运行在独立 `ELECTRON_RUN_AS_NODE=1` 子进程中的轻量 Unkernel 托管宿主（SRI v2）。
 *
 * 零 Node.js 依赖：
 *  1. 按需下载/复用本地 Alpine arm64 基础镜像（`fetchDistro` / 已导入 `.erofs`）并初始化纯净 `data.img`；
 *  2. 以只读 9p 将静态 Rust 二进制 `shuvix-execd`（`linux-arm64` musl）挂载进 `/opt/shuvix/runtime`；
 *  3. 在 Guest Linux 内直接启动 `/opt/shuvix/runtime/shuvix-execd --listen tcp://127.0.0.1:19001 --auth-token-env SHUVIX_EXECD_TOKEN`；
 *  4. 在宿主机 `127.0.0.1:0` 建立本地透明二进制 TCP 隧道转发至 `vm.connect(19001)`，
 *     供主进程 `ExecClient` 直接以原始 SEP v1 二进制帧通信（含 fs / grep / exec / pty）；
 *  5. 响应宿主机热挂载/卸载项目目录（9p `/workspace/<projectId>`）与优雅停机。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import net from 'node:net'
import { basename, join } from 'node:path'
import type {
  RuntimeEnvironmentPhase,
  RuntimeEnvironmentReadiness,
  UnikernelEnvConfig
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { RpcChannel } from './channel'

interface PrepareParams {
  envId: string
  envDir: string
  cacheDir: string
  importedImagePath: string
  config: UnikernelEnvConfig
}

interface BootParams {
  envId: string
  envDir: string
  cacheDir: string
  importedImagePath: string
  execdHostPath: string
  config: UnikernelEnvConfig
}

interface MountProjectParams {
  projectId: string
  hostPath: string
  readOnly: boolean
}

const GUEST_EXECD_PORT = 19001

const parentChannel = new RpcChannel({
  writeLine: (line) => {
    process.stdout.write(line + '\n')
  }
})

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => parentChannel.feed(chunk))
process.stdin.on('end', () => {
  void shutdown().finally(() => process.exit(0))
})

function emitStatus(
  envId: string,
  phase: RuntimeEnvironmentPhase,
  detail?: string,
  error?: string
): void {
  parentChannel.notify('host.status', { envId, phase, detail, error })
}

function emitPrepareStatus(
  envId: string,
  readiness: RuntimeEnvironmentReadiness,
  prepareDetail?: string,
  prepareError?: string
): void {
  parentChannel.notify('host.prepareStatus', { envId, readiness, prepareDetail, prepareError })
}

async function resolveDistroPath(
  uk: typeof import('unkernel/node'),
  distroName: string,
  cacheDir: string,
  importedImagePath: string,
  onDownloadProgress?: (pct: number) => void
): Promise<string> {
  if (importedImagePath && existsSync(importedImagePath)) {
    return importedImagePath
  }
  return await uk.fetchDistro(distroName, {
    cacheDir,
    onProgress: (p) => {
      if (p.stage === 'download' && p.total && p.loaded !== undefined) {
        const pct = Math.min(100, Math.round((p.loaded / p.total) * 100))
        onDownloadProgress?.(pct)
      }
    }
  })
}

// 活跃 VM 状态
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let vm: any = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let dataDisk: any = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let execdProc: any = null
let bridgeServer: net.Server | null = null
const bridgeSockets = new Set<net.Socket>()
const mountedProjects = new Map<
  string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  { hostPath: string; readOnly: boolean; handle: any }
>()
let activeEnvId = ''

async function shutdown(): Promise<void> {
  for (const sock of bridgeSockets) {
    try {
      sock.destroy()
    } catch {
      // ignore
    }
  }
  bridgeSockets.clear()

  if (bridgeServer) {
    const srv = bridgeServer
    bridgeServer = null
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }

  for (const m of mountedProjects.values()) {
    try {
      await m.handle?.unmount?.()
    } catch {
      // ignore
    }
  }
  mountedProjects.clear()

  if (execdProc) {
    try {
      await execdProc.kill?.()
    } catch {
      // ignore
    }
    execdProc = null
  }

  if (vm) {
    try {
      await vm.sync?.()
    } catch {
      // ignore
    }
    try {
      await vm.stop?.()
    } catch {
      // ignore
    }
    vm = null
  }

  if (dataDisk) {
    try {
      await dataDisk.close?.()
    } catch {
      // ignore
    }
    dataDisk = null
  }
}

parentChannel.onRequest('host.prepare', async (raw) => {
  const params = raw as PrepareParams
  mkdirSync(params.envDir, { recursive: true })
  mkdirSync(params.cacheDir, { recursive: true })
  process.env.UNKERNEL_CACHE_DIR = params.cacheDir

  const uk = await import('unkernel/node')

  emitPrepareStatus(params.envId, 'preparing', `Preparing ${params.config.distro} image…`)
  await resolveDistroPath(
    uk,
    params.config.distro,
    params.cacheDir,
    params.importedImagePath,
    (pct) => {
      emitPrepareStatus(params.envId, 'preparing', `Downloading ${params.config.distro} (${pct}%)`)
    }
  )

  const kernelMod = await uk.loadKernelModule(uk.bundledKernelUrl)
  const boot = uk.bundledBoot(kernelMod)
  if (!boot.datadisk) {
    throw new Error('Bundled unkernel image is missing datadisk template')
  }

  emitPrepareStatus(params.envId, 'preparing', 'Initializing environment disk…')
  const dataImgPath = join(params.envDir, 'data.img')
  if (!existsSync(dataImgPath)) {
    await uk.createImageFromKwsparse(dataImgPath, boot.datadisk)
  }

  emitPrepareStatus(params.envId, 'ready')
  return { ok: true }
})

parentChannel.onRequest('host.boot', async (raw) => {
  const params = raw as BootParams
  activeEnvId = params.envId
  mkdirSync(params.envDir, { recursive: true })
  mkdirSync(params.cacheDir, { recursive: true })
  process.env.UNKERNEL_CACHE_DIR = params.cacheDir

  if (!existsSync(params.execdHostPath)) {
    throw new Error(`Unkernel shuvix-execd binary not found: ${params.execdHostPath}`)
  }

  const uk = await import('unkernel/node')

  emitStatus(params.envId, 'booting', 'Loading Wasm Linux kernel…')
  const distro = await resolveDistroPath(
    uk,
    params.config.distro,
    params.cacheDir,
    params.importedImagePath,
    (pct) => {
      emitStatus(params.envId, 'downloading', `Downloading ${params.config.distro} (${pct}%)`)
    }
  )

  const kernelMod = await uk.loadKernelModule(uk.bundledKernelUrl)
  const dataImgPath = join(params.envDir, 'data.img')
  if (!existsSync(dataImgPath)) {
    const boot = uk.bundledBoot(kernelMod)
    if (!boot.datadisk) throw new Error('Bundled unkernel image is missing datadisk template')
    await uk.createImageFromKwsparse(dataImgPath, boot.datadisk)
  }

  const execdName = basename(params.execdHostPath)
  const execdBytes = new Uint8Array(readFileSync(params.execdHostPath))
  // 打包阶段 macOS 公证会去掉 guest ELF 的宿主 +x 位（0o644），Windows NTFS 亦无 POSIX +x 位；
  // 经 MemoryFs 显式以 0o755 挂入 Guest，确保跨平台始终可执行。
  const execFs = new uk.MemoryFs()
  execFs.writeFile(`/${execdName}`, execdBytes, { mode: 0o755 })

  emitStatus(params.envId, 'booting', 'Starting shuvix-execd inside Unkernel…')
  dataDisk = await uk.openDisk(dataImgPath)
  vm = await uk.createKernel({
    kernel: kernelMod,
    distro,
    disks: [dataDisk],
    memoryMiB: params.config.memoryMiB,
    ...(params.config.networkMode === 'host-proxy' ? { net: uk.directBackend() } : {}),
    mounts: {
      '/opt/shuvix/runtime': { fs: execFs, readOnly: true }
    }
  })

  const authToken = randomBytes(24).toString('hex')
  const psk = randomBytes(32).toString('hex')
  execdProc = await vm.spawn(
    `/opt/shuvix/runtime/${execdName}`,
    [
      '--listen',
      `tcp://127.0.0.1:${GUEST_EXECD_PORT}`,
      '--auth-token-env',
      'SHUVIX_EXECD_TOKEN',
      '--psk-env',
      'SHUVIX_EXECD_PSK'
    ],
    {
      pty: false,
      env: {
        SHUVIX_EXECD_TOKEN: authToken,
        SHUVIX_EXECD_PSK: psk
      }
    }
  )

  // Forward Guest execd stderr to host stderr for diagnostics
  void (async () => {
    const errReader = execdProc.stderr.getReader()
    const dec = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await errReader.read()
        if (done) break
        process.stderr.write(`[execd:${params.envId}] ` + dec.decode(value, { stream: true }))
      }
    } catch {
      // ignore
    }
  })()

  // Wait for EXECD_READY line
  const outReader = execdProc.stdout.getReader()
  const dec = new TextDecoder()
  let readyBuf = ''
  while (!readyBuf.includes('EXECD_READY')) {
    const { value, done } = await outReader.read()
    if (done) throw new Error('Guest shuvix-execd exited before EXECD_READY')
    readyBuf += dec.decode(value, { stream: true })
  }
  outReader.releaseLock()

  // Expose raw binary TCP bridge on 127.0.0.1:0 -> vm.connect(GUEST_EXECD_PORT)
  bridgeServer = net.createServer((clientSock) => {
    bridgeSockets.add(clientSock)
    clientSock.setNoDelay(true)

    let guestWriter: WritableStreamDefaultWriter<Uint8Array> | null = null
    let closed = false

    const cleanup = (): void => {
      if (closed) return
      closed = true
      bridgeSockets.delete(clientSock)
      try {
        void guestWriter?.close?.()
      } catch {
        // ignore
      }
      clientSock.destroy()
    }

    void (async () => {
      try {
        if (!vm) throw new Error('Unkernel VM stopped')
        const guestSock = await vm.connect(GUEST_EXECD_PORT)
        guestWriter = guestSock.writable.getWriter()

        clientSock.on('data', (chunk: Buffer) => {
          if (closed || !guestWriter) return
          const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          void guestWriter.write(bytes).catch(() => cleanup())
        })
        clientSock.once('close', cleanup)
        clientSock.once('error', cleanup)

        const guestReader = guestSock.readable.getReader()
        while (!closed) {
          const { value, done } = await guestReader.read()
          if (done) break
          if (value && !clientSock.destroyed) {
            clientSock.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
          }
        }
      } catch {
        // ignore disconnect
      } finally {
        cleanup()
      }
    })()
  })

  const bridgePort = await new Promise<number>((resolve, reject) => {
    bridgeServer!.once('error', reject)
    bridgeServer!.listen(0, '127.0.0.1', () => {
      const addr = bridgeServer!.address()
      if (addr && typeof addr === 'object') {
        resolve(addr.port)
      } else {
        reject(new Error('Failed to obtain Unkernel bridge port'))
      }
    })
  })

  emitStatus(params.envId, 'running')
  return { ok: true, bridgePort, authToken, psk }
})

parentChannel.onRequest('host.mountProject', async (raw) => {
  if (!vm) throw new Error('Unkernel VM is not running')
  const { projectId, hostPath, readOnly } = raw as MountProjectParams
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
    throw new Error(`Invalid workspace mountKey: ${projectId}`)
  }
  if (!existsSync(hostPath)) {
    mkdirSync(hostPath, { recursive: true })
  }
  const realHostPath = realpathSync(hostPath)
  const existing = mountedProjects.get(projectId)
  if (existing && existing.hostPath === realHostPath && existing.readOnly === readOnly) {
    return { guestPath: `/workspace/${projectId}` }
  }
  if (existing) {
    await existing.handle?.unmount?.()
    mountedProjects.delete(projectId)
  }
  const uk = await import('unkernel/node')
  const guestPath = `/workspace/${projectId}`
  const handle = await vm.mount(guestPath, uk.nodeFs(realHostPath), { readOnly })
  mountedProjects.set(projectId, { hostPath: realHostPath, readOnly, handle })
  return { guestPath }
})

parentChannel.onRequest('host.unmountProject', async (raw) => {
  const { projectId } = raw as { projectId: string }
  const existing = mountedProjects.get(projectId)
  if (existing) {
    await existing.handle?.unmount?.()
    mountedProjects.delete(projectId)
  }
  return { ok: true }
})

parentChannel.onRequest('host.stop', async () => {
  await shutdown()
  if (activeEnvId) emitStatus(activeEnvId, 'stopped')
  setTimeout(() => process.exit(0), 20)
  return { ok: true }
})
