/**
 * unkernelHost —— 运行在独立 `ELECTRON_RUN_AS_NODE=1` 子进程中的 Unkernel 托管宿主。
 *
 * 职责：
 *  1. 按需下载并缓存 Alpine arm64 基础镜像（`fetchDistro`），创建/打开环境专属 ext4 `data.img`；
 *  2. 首次启动若 Guest 内未安装 `/usr/bin/node`，短暂带外网安装 Alpine `nodejs` 并落盘到 `data.img`；
 *  3. 以配置的 `memoryMiB`、`networkMode`（缺省离线）和只读 9p `/opt/shuvix/runtime` 启动 Wasm Linux；
 *  4. 拉起 Guest 内的 `node --jitless /opt/shuvix/runtime/guestRuntimeWorker.js`，经 `vm.connect(19001)`
 *     （AF_VSOCK 隧道，不依赖外网）完成一次性 token 鉴权，并双向桥接宿主机主进程 ↔ Guest Worker；
 *  5. 响应宿主机热挂载/卸载项目目录（9p `/workspace/<projectId>`）与优雅关机。
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type {
  RuntimeEnvironmentPhase,
  RuntimeEnvironmentReadiness,
  UnikernelEnvConfig
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { RpcChannel } from './channel'

/** 递增此版本号可强制所有环境重新提取最新的隔离 Node 运行时 */
const RUNTIME_ABI_REV = 'r1'

interface BootParams {
  envId: string
  envDir: string
  cacheDir: string
  runtimeBaseDir: string
  importedImagePath: string
  runtimeDir: string
  workerFile: string
  config: UnikernelEnvConfig
}

interface PrepareParams {
  envId: string
  envDir: string
  cacheDir: string
  runtimeBaseDir: string
  importedImagePath: string
  config: UnikernelEnvConfig
}

interface MountProjectParams {
  projectId: string
  hostPath: string
  readOnly: boolean
}

const GUEST_CHANNEL_PORT = 19001

// 主进程通信通道（stdin/stdout NDJSON；日志一律走 stderr）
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

/** 按「distro + ABI 版本 + 镜像头部/大小指纹」计算隔离 Node 运行时目录，镜像或 ABI 升级时自动刷新 */
function computeVersionedRuntimeDir(
  runtimeBaseDir: string,
  distroName: string,
  distroFilePath: string
): { key: string; dir: string; distroSize: number } {
  const st = statSync(distroFilePath)
  const sampleLen = Math.min(65536, st.size)
  const buf = Buffer.alloc(sampleLen)
  const fd = openSync(distroFilePath, 'r')
  try {
    readSync(fd, buf, 0, sampleLen, 0)
  } finally {
    closeSync(fd)
  }
  const fp = createHash('sha256')
    .update(String(st.size))
    .update(':')
    .update(buf)
    .digest('hex')
    .slice(0, 12)
  const key = `${distroName}-${RUNTIME_ABI_REV}-${fp}`
  return { key, dir: join(runtimeBaseDir, key), distroSize: st.size }
}

/** 新版隔离运行时提取成功后，清理同 distro 下不再使用的旧版目录 */
function pruneOldRuntimeDirs(runtimeBaseDir: string, distroName: string, keepKey: string): void {
  try {
    for (const entry of readdirSync(runtimeBaseDir)) {
      if (entry === keepKey) continue
      if (entry.startsWith(`${distroName}-`)) {
        rmSync(join(runtimeBaseDir, entry), { recursive: true, force: true })
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

let activeEnvId = ''
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let vm: any = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let dataDisk: any = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let workerProc: any = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let guestSock: any = null
let guestChannel: RpcChannel | null = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mountedProjects = new Map<string, { hostPath: string; readOnly: boolean; handle: any }>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const activePtys = new Map<string, any>()
let ptyCounter = 0

async function shutdown(): Promise<void> {
  for (const [, p] of activePtys) {
    try {
      await p?.close?.()
    } catch {
      // ignore
    }
  }
  activePtys.clear()
  const ch = guestChannel
  guestChannel = null
  ch?.close('unkernelHost shutting down')
  try {
    guestSock?.close?.()
  } catch {
    // ignore
  }
  guestSock = null
  try {
    await workerProc?.kill?.('SIGTERM')
  } catch {
    // ignore
  }
  workerProc = null
  for (const [, entry] of mountedProjects) {
    try {
      await entry.handle?.unmount?.()
    } catch {
      // ignore
    }
  }
  mountedProjects.clear()
  if (vm) {
    try {
      await vm.sync()
    } catch {
      // ignore
    }
    try {
      await vm.stop()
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
  mkdirSync(params.runtimeBaseDir, { recursive: true })
  process.env.UNKERNEL_CACHE_DIR = params.cacheDir

  const uk = await import('unkernel/node')

  // 1. 获取基础镜像（若用户已导入本地 .erofs 则零网络复用；否则走按需下载并缓存）
  emitPrepareStatus(params.envId, 'preparing', `Preparing ${params.config.distro} image…`)
  const distro = await resolveDistroPath(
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

  // 2. 按「distro + ABI 版本 + 镜像指纹」全局一次性提取隔离的 Linux arm64 Node 运行时
  //    镜像或 ABI 升级时自动落到新目录并清理旧版；绝不污染用户环境的 data.img 或 /usr/bin/node
  const {
    key: runtimeKey,
    dir: versionedNodeDir,
    distroSize
  } = computeVersionedRuntimeDir(params.runtimeBaseDir, params.config.distro, distro)
  mkdirSync(versionedNodeDir, { recursive: true })
  const readyMarker = join(versionedNodeDir, '.ready')
  const nodeBin = join(versionedNodeDir, 'bin', 'node')
  if (!existsSync(readyMarker) || !existsSync(nodeBin)) {
    emitPrepareStatus(params.envId, 'preparing', 'Preparing isolated Node.js runtime (one-time)…')
    const tmpImgPath = join(versionedNodeDir, `.extract-${process.pid}-${Date.now()}.img`)
    await uk.createImageFromKwsparse(tmpImgPath, boot.datadisk)
    const scratchDisk = await uk.openDisk(tmpImgPath)
    const extractVm = await uk.createKernel({
      kernel: kernelMod,
      distro,
      disks: [scratchDisk],
      memoryMiB: Math.max(512, params.config.memoryMiB),
      net: uk.directBackend(),
      mounts: {
        '/out': { fs: uk.nodeFs(versionedNodeDir), readOnly: false }
      }
    })
    try {
      const script = [
        'set -e',
        'apk update && apk add --no-cache nodejs',
        'mkdir -p /out/bin /out/lib',
        'cp -f /usr/bin/node /out/bin/node',
        'chmod 755 /out/bin/node',
        "for lib in $(ldd /usr/bin/node | awk '/=> \\//{print $3}'); do",
        '  case "$lib" in',
        '    *ld-musl*) ;;',
        '    *) cp -fL "$lib" /out/lib/ ;;',
        '  esac',
        'done',
        'LD_LIBRARY_PATH=/out/lib /out/bin/node --jitless -v'
      ].join('\n')
      const res = await extractVm.exec('/bin/sh', ['-c', script], { user: 'root' })
      if (res.exitCode !== 0) {
        throw new Error(
          `Failed to prepare isolated Node.js runtime: ${(res.stderr || res.stdout).trim()}`
        )
      }
      writeFileSync(
        readyMarker,
        JSON.stringify({
          key: runtimeKey,
          nodeVersion: res.stdout.trim(),
          distroSize,
          createdAt: new Date().toISOString()
        }),
        'utf8'
      )
      pruneOldRuntimeDirs(params.runtimeBaseDir, params.config.distro, runtimeKey)
    } finally {
      await extractVm.stop().catch(() => undefined)
      ;(scratchDisk as { close?: () => void }).close?.()
      rmSync(tmpImgPath, { force: true })
    }
  }

  // 3. 初始化当前环境的纯净 ext4 data.img（若已存在则保留用户数据）
  emitPrepareStatus(params.envId, 'preparing', 'Initializing environment disk…')
  const dataImgPath = join(params.envDir, 'data.img')
  if (!existsSync(dataImgPath)) {
    await uk.createImageFromKwsparse(dataImgPath, boot.datadisk)
  }
  writeFileSync(
    join(params.envDir, '.provisioned'),
    JSON.stringify({ runtimeKey, provisionedAt: new Date().toISOString() }),
    'utf8'
  )
  emitPrepareStatus(params.envId, 'ready')
  return { ok: true }
})

parentChannel.onRequest('host.boot', async (raw) => {
  const params = raw as BootParams
  activeEnvId = params.envId
  mkdirSync(params.envDir, { recursive: true })
  mkdirSync(params.cacheDir, { recursive: true })
  process.env.UNKERNEL_CACHE_DIR = params.cacheDir

  const uk = await import('unkernel/node')

  // 1. 解析本地已就绪的基础镜像（准备阶段已完成缓存/导入，启动期纯离线）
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

  // 2. 加载内核 Wasm 与持久 ext4 数据盘
  const kernelMod = await uk.loadKernelModule(uk.bundledKernelUrl)
  const dataImgPath = join(params.envDir, 'data.img')
  if (!existsSync(dataImgPath)) {
    const boot = uk.bundledBoot(kernelMod)
    if (!boot.datadisk) throw new Error('Bundled unkernel image is missing datadisk template')
    await uk.createImageFromKwsparse(dataImgPath, boot.datadisk)
  }

  // 3. 按当前镜像指纹定位对应的隔离只读 Node 运行时
  const { dir: versionedNodeDir } = computeVersionedRuntimeDir(
    params.runtimeBaseDir,
    params.config.distro,
    distro
  )
  const useIsolatedNode =
    existsSync(join(versionedNodeDir, '.ready')) &&
    existsSync(join(versionedNodeDir, 'bin', 'node'))

  emitStatus(params.envId, 'booting', 'Starting runtime worker inside Unkernel…')
  dataDisk = await uk.openDisk(dataImgPath)
  vm = await uk.createKernel({
    kernel: kernelMod,
    distro,
    disks: [dataDisk],
    memoryMiB: params.config.memoryMiB,
    ...(params.config.networkMode === 'host-proxy' ? { net: uk.directBackend() } : {}),
    mounts: {
      '/opt/shuvix/runtime': { fs: uk.nodeFs(params.runtimeDir), readOnly: true },
      ...(useIsolatedNode
        ? { '/opt/shuvix/node': { fs: uk.nodeFs(versionedNodeDir), readOnly: true } }
        : {})
    }
  })

  // 4. 启动 Guest Runtime Worker（优先使用隔离的 /opt/shuvix/node，不占用 Guest PATH / /usr/bin/node）
  const token = randomBytes(24).toString('hex')
  const nodeExecutable = useIsolatedNode ? '/opt/shuvix/node/bin/node' : '/usr/bin/node'
  workerProc = await vm.spawn(
    nodeExecutable,
    ['--jitless', `/opt/shuvix/runtime/${params.workerFile}`],
    {
      pty: false,
      env: {
        ...(useIsolatedNode ? { LD_LIBRARY_PATH: '/opt/shuvix/node/lib' } : {}),
        SHUVIX_CHANNEL_PORT: String(GUEST_CHANNEL_PORT),
        SHUVIX_CHANNEL_TOKEN: token
      }
    }
  )

  // 透传 Guest Worker stderr 到宿主子进程 stderr 便于排查
  void (async () => {
    const errReader = workerProc.stderr.getReader()
    const dec = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await errReader.read()
        if (done) break
        process.stderr.write(`[guest:${params.envId}] ` + dec.decode(value, { stream: true }))
      }
    } catch {
      // ignore
    }
  })()

  // 等待 WORKER_READY
  const outReader = workerProc.stdout.getReader()
  const dec = new TextDecoder()
  let readyBuf = ''
  while (!readyBuf.includes('WORKER_READY\n')) {
    const { value, done } = await outReader.read()
    if (done) throw new Error('Guest runtime worker exited before WORKER_READY')
    readyBuf += dec.decode(value, { stream: true })
  }

  // 经 AF_VSOCK 隧道连接 Guest 127.0.0.1:19001（无外网也可用）
  guestSock = await vm.connect(GUEST_CHANNEL_PORT)
  const writer = guestSock.writable.getWriter()
  const enc = new TextEncoder()
  guestChannel = new RpcChannel({
    writeLine: (line) => {
      void writer.write(enc.encode(line + '\n'))
    }
  })

  // Guest → Host 能力请求一律桥接回主进程（storage.* / models.* / knowledge.* / library.* / mcp.*）
  guestChannel.onFallbackRequest((method, p) => parentChannel.call(method, p))
  guestChannel.onFallbackStreamRequest(async (method, p, emit) => {
    for await (const ev of parentChannel.streamCall(method, p)) {
      emit(ev)
    }
  })
  guestChannel.onFallbackNotify((method, p) => parentChannel.notify(method, p))

  // 后台读取 Guest 通道帧
  void (async () => {
    const reader = guestSock.readable.getReader()
    const sockDec = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        guestChannel?.feed(sockDec.decode(value, { stream: true }))
      }
    } catch {
      // ignore
    } finally {
      guestChannel?.close('Guest socket closed')
    }
  })()

  // 一次性 capability token 鉴权
  const auth = await guestChannel.call<{ ok: boolean; node?: string }>('guest.auth', { token })
  if (!auth?.ok) throw new Error('Guest runtime worker authentication failed')

  emitStatus(params.envId, 'running')
  return { ok: true, node: auth.node }
})

parentChannel.onRequest('host.mountProject', async (raw) => {
  if (!vm) throw new Error('Unkernel VM is not running')
  const { projectId, hostPath, readOnly } = raw as MountProjectParams
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
    throw new Error(`Invalid projectId for mount: ${projectId}`)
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

parentChannel.onRequest('host.ptyOpen', async (raw) => {
  if (!vm) throw new Error('Unkernel VM is not running')
  const params = raw as { ptyId?: string; cols?: number; rows?: number; cwd?: string }
  const cols = Math.max(10, Math.min(500, Math.round(params.cols ?? 80)))
  const rows = Math.max(4, Math.min(200, Math.round(params.rows ?? 24)))
  const ptyId =
    typeof params.ptyId === 'string' && params.ptyId.trim()
      ? params.ptyId
      : `uk_pty_${++ptyCounter}_${Date.now()}`

  const pty = await vm.spawn(
    '/bin/sh',
    ['-c', 'if [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi'],
    {
      pty: true,
      cols,
      rows,
      term: 'xterm-256color',
      ...(params.cwd ? { cwd: params.cwd } : {})
    }
  )

  activePtys.set(ptyId, pty)

  void (async () => {
    const reader = pty.output.getReader()
    const dec = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        const data = dec.decode(value, { stream: true })
        if (data) {
          parentChannel.notify('host.ptyData', { ptyId, data })
        }
      }
      const tail = dec.decode()
      if (tail) {
        parentChannel.notify('host.ptyData', { ptyId, data: tail })
      }
    } catch {
      // ignore stream read errors on close/reset
    }

    let exitCode = 0
    try {
      const end = await pty.ended
      if (end?.type === 'exit' && typeof end.code === 'number') {
        exitCode = end.code
      } else if (end?.type === 'signal' && typeof end.signal === 'number') {
        exitCode = 128 + end.signal
      }
    } catch {
      exitCode = 1
    } finally {
      activePtys.delete(ptyId)
      parentChannel.notify('host.ptyExit', { ptyId, exitCode })
    }
  })()

  return { ptyId }
})

parentChannel.onNotify('host.ptyWrite', (raw) => {
  const { ptyId, data } = raw as { ptyId: string; data: string }
  const pty = activePtys.get(ptyId)
  if (pty && typeof data === 'string') {
    void Promise.resolve(pty.write(data)).catch(() => undefined)
  }
})

parentChannel.onNotify('host.ptyResize', (raw) => {
  const { ptyId, cols, rows } = raw as { ptyId: string; cols: number; rows: number }
  const pty = activePtys.get(ptyId)
  if (pty) {
    try {
      pty.resize(
        Math.max(10, Math.min(500, Math.round(cols))),
        Math.max(4, Math.min(200, Math.round(rows)))
      )
    } catch {
      // ignore
    }
  }
})

parentChannel.onNotify('host.ptyClose', (raw) => {
  const { ptyId } = raw as { ptyId: string }
  const pty = activePtys.get(ptyId)
  if (pty) {
    activePtys.delete(ptyId)
    void Promise.resolve(pty.close?.()).catch(() => undefined)
  }
})

parentChannel.onRequest('host.stop', async () => {
  await shutdown()
  if (activeEnvId) emitStatus(activeEnvId, 'stopped')
  setTimeout(() => process.exit(0), 20)
  return { ok: true }
})

// 主进程 → Guest 的其他请求/通知全部桥接给 Guest Worker
parentChannel.onFallbackRequest((method, params) => {
  if (!guestChannel || guestChannel.isClosed) {
    return Promise.reject(new Error(`Guest runtime channel is not connected (${method})`))
  }
  return guestChannel.call(method, params)
})

parentChannel.onFallbackStreamRequest(async (method, params, emit) => {
  if (!guestChannel || guestChannel.isClosed) {
    throw new Error(`Guest runtime channel is not connected (${method})`)
  }
  for await (const ev of guestChannel.streamCall(method, params)) {
    emit(ev)
  }
})

parentChannel.onFallbackNotify((method, params) => {
  guestChannel?.notify(method, params)
})
