/**
 * iOS 宿主运行时执行后端（非默认沙箱，`runtimeEnvId = 'host'`）：
 * 通过 Capacitor 插件 `ShuviXHostExecd` 驱动 App 进程内嵌的 Rust `shuvix-execd` 线程，
 * 走 `connectExecdDuplex` → `ExecClient`（`sendPskLine: false`，内嵌 FFI 不读明文 PSK 行），
 * 与桌面 `localExecDriver`、iOS unkernel 共用同一 `ExecClient` / `createExecRuntimeTools` 执行契约。
 * 服务端 `allow_process = false`：只能做 fs / rg / git 文件读写，不能 spawn 进程、开 pty、连 ssh。
 */
import { registerPlugin } from '@capacitor/core'
import type { PluginListenerHandle } from '@capacitor/core'
import {
  ExecClient,
  connectExecdDuplex,
  generateExecdPskHex,
  type ByteDuplex
} from '@shuvix/exec-client'

interface HostExecdEventPayload {
  handleId: string
  data?: string
  closed?: boolean
}

interface ShuviXHostExecdNativePlugin {
  start(options: { handleId: string; pskHex: string }): Promise<{ handleId: string }>
  write(options: { handleId: string; data: string }): Promise<void>
  close(options: { handleId: string }): Promise<void>
  addListener(
    eventName: 'hostExecdEvent',
    listenerFunc: (event: HostExecdEventPayload) => void
  ): Promise<PluginListenerHandle>
}

export interface NativeWorkspacePaths {
  /** iOS `<Documents>` 根（iOS「文件」App 可见） */
  readonly documentsPath: string
  /** `<Documents>/shuvix`（配置、知识库、DB、文件库、产物） */
  readonly shuvixPath: string
  /** `<Documents>/Projects`（用户自选项目原生文件区域，iOS「文件」App 可见） */
  readonly projectsPath: string
  /** `<Library>/Application Support/shuvix/temp_workspace`（临时对话每会话独立宿主工作区，对标桌面） */
  readonly tempWorkspacesPath: string
}

interface ShuviXFsBasePathPlugin {
  basePath(): Promise<{ path: string }>
  workspacePaths?(): Promise<Partial<NativeWorkspacePaths>>
}

let cachedNativePlugin: ShuviXHostExecdNativePlugin | null = null

function getNativePlugin(): ShuviXHostExecdNativePlugin {
  if (!cachedNativePlugin) {
    cachedNativePlugin = registerPlugin<ShuviXHostExecdNativePlugin>('ShuviXHostExecd')
  }
  return cachedNativePlugin
}

/** 原生沙盒 `<Documents>/shuvix` 的真实绝对路径（带空格时 canonicalize 已统一处理） */
export async function readNativeShuvixBasePath(): Promise<string> {
  const fsPlugin = registerPlugin<ShuviXFsBasePathPlugin>('ShuviXFs')
  const res = await fsPlugin.basePath()
  return res.path.replace(/\/+$/, '')
}

function stripSlash(p: string): string {
  const trimmed = p.trim()
  if (!trimmed || trimmed === '/') return trimmed
  return trimmed.replace(/\/+$/, '')
}

function parentDirOf(p: string): string {
  const clean = stripSlash(p)
  const idx = clean.lastIndexOf('/')
  return idx <= 0 ? '/' : clean.slice(0, idx)
}

/**
 * 读取 iOS 原生两块工作目录区域（项目区 + 临时对话区）及宿主配置根路径。
 * 兼容旧原生桥或测试桩仅提供 `basePath()` 的情况：按约定路径安全派生。
 */
export async function readNativeWorkspacePaths(): Promise<NativeWorkspacePaths> {
  const fsPlugin = registerPlugin<ShuviXFsBasePathPlugin>('ShuviXFs')
  if (typeof fsPlugin.workspacePaths === 'function') {
    try {
      const res = await fsPlugin.workspacePaths()
      if (
        res &&
        typeof res.shuvixPath === 'string' &&
        typeof res.projectsPath === 'string' &&
        typeof res.tempWorkspacesPath === 'string'
      ) {
        const shuvixPath = stripSlash(res.shuvixPath)
        const documentsPath =
          typeof res.documentsPath === 'string' && res.documentsPath.trim()
            ? stripSlash(res.documentsPath)
            : parentDirOf(shuvixPath)
        return {
          documentsPath,
          shuvixPath,
          projectsPath: stripSlash(res.projectsPath),
          tempWorkspacesPath: stripSlash(res.tempWorkspacesPath)
        }
      }
    } catch {
      // Fall back to basePath() derivation below
    }
  }
  const shuvixPath = await readNativeShuvixBasePath()
  const documentsPath = parentDirOf(shuvixPath)
  const docsPrefix = documentsPath === '/' ? '' : documentsPath
  return {
    documentsPath,
    shuvixPath,
    projectsPath: `${docsPrefix}/Projects`,
    tempWorkspacesPath: `${shuvixPath}/temp_workspace`
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** 宿主内嵌 execd 进程内连接与断线重连管理（行为对齐 `iosUnkernelExecDriver`）。 */
export class IosHostExecdDriver {
  private client: ExecClient | null = null
  private opening: Promise<ExecClient> | null = null
  private status: 'off' | 'connecting' | 'running' = 'off'
  private openDuplexImpl: (() => Promise<ByteDuplex>) | null

  constructor(opts: { openDuplex?: () => Promise<ByteDuplex> } = {}) {
    this.openDuplexImpl = opts.openDuplex ?? null
  }

  getStatus(): { phase: 'off' | 'connecting' | 'running' } {
    return { phase: this.status }
  }

  async ensureClient(forceReconnect = false): Promise<ExecClient> {
    // 已有在途打开直接合并（即使 forceReconnect 也不并行开孤儿连接）；健康且非强制时复用现有连接
    if (this.opening) return this.opening
    if (this.client && !this.client.isClosed && !forceReconnect) return this.client
    const p = this.openOnce()
      .then((c) => {
        if (this.opening === p) this.opening = null
        this.client = c
        this.status = 'running'
        return c
      })
      .catch((err) => {
        if (this.opening === p) this.opening = null
        this.client = null
        this.status = 'off'
        throw err
      })
    this.opening = p
    return p
  }

  private async openOnce(): Promise<ExecClient> {
    this.status = 'connecting'
    const pskHex = generateExecdPskHex()
    const duplex = this.openDuplexImpl
      ? await this.openDuplexImpl()
      : await openNativeHostByteDuplex(pskHex)
    try {
      return await connectExecdDuplex(duplex, pskHex, {
        heartbeatIntervalMs: 15_000,
        sendPskLine: false
      })
    } catch (err) {
      try {
        await duplex.close()
      } catch {
        /* ignore close failure */
      }
      throw err
    }
  }
}

async function openNativeHostByteDuplex(pskHex: string): Promise<ByteDuplex> {
  const plugin = getNativePlugin()
  const handleId = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `host-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

  // 订阅前的服务端 hello 字节先缓存，onData 首次挂监听时按序补发，握手不丢字节
  const earlyChunks: Uint8Array[] = []
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  let closed = false
  let cleanupPromise: Promise<void> | null = null

  const emitClose = (reason?: string): void => {
    if (closed) return
    closed = true
    for (const l of [...closeListeners]) l(reason)
  }

  const listener: PluginListenerHandle = await plugin.addListener(
    'hostExecdEvent',
    (ev: HostExecdEventPayload) => {
      if (!ev || ev.handleId !== handleId) return
      if (typeof ev.data === 'string' && !closed) {
        const bytes = base64ToBytes(ev.data)
        if (dataListeners.size > 0) {
          for (const l of [...dataListeners]) l(bytes)
        } else {
          earlyChunks.push(bytes)
        }
      }
      if (ev.closed) emitClose('host execd closed')
    }
  )

  const duplex: ByteDuplex = {
    write(chunk: Uint8Array): Promise<void> {
      if (closed) return Promise.reject(new Error('host shuvix-execd duplex is closed'))
      return plugin.write({ handleId, data: bytesToBase64(chunk) }).then(() => undefined)
    },
    onData(cb: (chunk: Uint8Array) => void): () => void {
      dataListeners.add(cb)
      if (earlyChunks.length > 0) {
        const pending = earlyChunks.splice(0)
        for (const chunk of pending) cb(chunk)
      }
      return () => {
        dataListeners.delete(cb)
      }
    },
    onClose(cb: (reason?: string) => void): () => void {
      if (closed) cb('host execd closed')
      else closeListeners.add(cb)
      return () => {
        closeListeners.delete(cb)
      }
    },
    async close(): Promise<void> {
      // closed 只表示字节流已终止；emitClose 负责置位并通知一次，cleanupPromise 保证清理恰好执行一次
      if (cleanupPromise) return cleanupPromise
      cleanupPromise = (async () => {
        emitClose('closed')
        try {
          await listener.remove()
        } catch {
          /* listener already removed */
        }
        try {
          await plugin.close({ handleId })
        } catch {
          /* native side already closed */
        }
      })()
      return cleanupPromise
    }
  }

  try {
    await plugin.start({ handleId, pskHex })
  } catch (err) {
    await listener.remove().catch(() => undefined)
    throw err
  }
  return duplex
}

export const iosHostExecdDriver = new IosHostExecdDriver()
