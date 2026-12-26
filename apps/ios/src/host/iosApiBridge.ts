/**
 * iOS 端进程内 `window.api`（ShuviXAPI）与 `ViewServer`（SyncLinkChannel）薄传输壳。
 *
 * 本文件只负责三件事：
 * 1. 创建进程内 `SyncLinkChannel`（将 `FrameLink` 接到 `host.viewServer`）；
 * 2. 创建 `ApiTransport`（把 `invoke` / `send` / `on` 路由到 `bridge/handlers/` 与 `host`）；
 * 3. 导出 `createIosWindowApi()`，组装 `buildApi(API_TABLE, transport, ...)`。
 *
 * 【架构边界】请勿在本文件内添加任何业务逻辑、存储初始化、工具定义或领域状态：
 * - 宿主内核与编排装配 → `apps/ios/src/host/kernel/`
 * - IPC 领域处理器 / 笔记路由 / 平台能力桥 → `apps/ios/src/host/bridge/`
 * - 共享业务核心 → `packages/agent-runtime/` 与 `packages/app-storage/`
 */
import './nodeBufferPolyfill'
import { FrameLink } from '@shuvix/agent-runtime'
import { IOS_HOST_CAPABILITIES } from '@shuvix/chat-protocol/hostCapabilities'
import type { JsonValue, SyncLinkChannel } from '@shuvix/chat-protocol/sync'
import { API_TABLE } from '../../../desktop/src/shared/apiTable'
import {
  buildApi,
  createCommonOverrides,
  type ApiTransport,
  type WebApi
} from '../../../desktop/src/shared/buildApi'
import { notifyIosAppReady } from './iosLayoutMetrics'
import { installIosLogHooks, iosAppLog } from './bridge/appLog'
import { buildMobileInvokeHandlers } from './bridge/handlers'
import { encodeUtf8 } from './bridge/types'
import { MobileAppHost } from './kernel/mobileAppHost'

function createSyncChannel(host: MobileAppHost): SyncLinkChannel {
  return {
    send: (linkId: string, frame: JsonValue) => {
      if (typeof linkId !== 'string' || !linkId) return
      const isObj = typeof frame === 'object' && frame !== null && !Array.isArray(frame)
      if (!isObj) return
      const typed = frame as { t?: unknown }
      let link = host.syncLinks.get(linkId)
      if (typed.t === 'hello') {
        link?.ended('superseded by hello')
        const next = new FrameLink(
          (outFrame) => {
            queueMicrotask(() => {
              for (const cb of [...host.syncFrameListeners]) {
                try {
                  cb(linkId, outFrame as JsonValue)
                } catch {
                  // ignore
                }
              }
            })
          },
          () => {
            if (host.syncLinks.get(linkId) === next) {
              host.syncLinks.delete(linkId)
            }
          }
        )
        host.syncLinks.set(linkId, next)
        host.viewServer.accept(next, { kind: 'window', webContentsId: 1 })
        link = next
      }
      link?.deliver(frame)
    },
    onFrame: (callback) => {
      host.syncFrameListeners.add(callback)
      return () => {
        host.syncFrameListeners.delete(callback)
      }
    }
  }
}

function handleSend(host: MobileAppHost, channel: string, args: unknown[]): void {
  if (channel === 'app:window-ready') {
    notifyIosAppReady()
    return
  }
  if (channel === 'terminal:write') {
    const p = args[0] as { terminalId?: string; id?: string; data?: string } | undefined
    const targetId = p?.terminalId ?? p?.id
    if (targetId && typeof p?.data === 'string') {
      const pty = host.ptys.get(targetId)
      if (pty) void pty.handle.write(encodeUtf8(p.data)).catch(() => undefined)
    }
    return
  }
  if (channel === 'terminal:resize') {
    const p = args[0] as
      | { terminalId?: string; id?: string; cols?: number; rows?: number }
      | undefined
    const targetId = p?.terminalId ?? p?.id
    if (targetId && p?.cols && p?.rows) {
      const pty = host.ptys.get(targetId)
      if (pty) {
        const cols = Math.max(10, Math.min(500, Math.round(p.cols)))
        const rows = Math.max(4, Math.min(200, Math.round(p.rows)))
        void pty.handle.resize(cols, rows).catch(() => undefined)
      }
    }
  }
}

function createTransport(
  host: MobileAppHost,
  invokeHandlers: Map<string, (...args: unknown[]) => unknown>
): ApiTransport {
  return {
    invoke: async (channel, ...args) => {
      const handler = invokeHandlers.get(channel)
      if (!handler) {
        iosAppLog.append('warn', 'ipc', `unhandled channel: ${channel}`)
        return { success: false }
      }
      return await handler(...args)
    },
    send: (channel, ...args) => handleSend(host, channel, args),
    on: (channel, listener) => {
      let set = host.eventListeners.get(channel)
      if (!set) {
        set = new Set()
        host.eventListeners.set(channel, set)
      }
      set.add(listener)
      return () => {
        set!.delete(listener)
      }
    }
  }
}

let activeIosHost: MobileAppHost | undefined

export async function createIosWindowApi(): Promise<WebApi> {
  installIosLogHooks()
  activeIosHost?.dispose()
  const host = new MobileAppHost()
  await host.init()
  activeIosHost = host
  const invokeHandlers = buildMobileInvokeHandlers(host.buildHostContext())
  const transport = createTransport(host, invokeHandlers)
  const api = buildApi(API_TABLE, transport, {
    ...createCommonOverrides(transport),
    app: { platform: 'web' as const, capabilities: IOS_HOST_CAPABILITIES },
    sync: createSyncChannel(host)
  })
  // iOS 仅提供内置 Alpine Linux Wasm 沙盒，不暴露未实现的新建/编辑/删除/导入镜像方法，
  // 让 RuntimeEnvSettings 等共享 UI 按能力探测准确隐藏对应入口
  const rt = api.runtimeEnv as Record<string, unknown>
  delete rt.create
  delete rt.update
  delete rt.delete
  delete rt.importImage
  return api
}
