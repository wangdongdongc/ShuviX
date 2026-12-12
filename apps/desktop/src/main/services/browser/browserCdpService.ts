/**
 * 桌面 CDP 传输工厂 + per-tab attach 管理。
 *
 * per-tab 生命周期 / UID 映射 / network+console 缓冲统一走共享 CdpAttachManager
 * （@shuvix/agent-runtime，与扩展同一份）；本文件只保留 Electron webContents.debugger
 * 的 transport 工厂与外部断开兜底。tabId 即 browserViewService 的 UUID。
 *
 * 与旧实现的行为差异（刻意）：不再"只 attach 激活 view、切 tab 即断开"——
 * 操作以显式 tabId 为准，切 tab 不丢 network/console 缓冲。
 */

import { CdpAttachManager, type CdpTabTransportFactory } from '@shuvix/agent-runtime'
import { nativeImage, type NativeImage, type WebContents } from 'electron'
import { getBrowserHostWindow, getTabView, noteTabStateChanged } from './browserViewService'
import { installAgentGuards, uninstallAgentGuards } from './agentGuards'
import { noteAgentCaptureChange } from './agentDevtools'
import { createLogger } from '../../logger'

const log = createLogger('BrowserCDP')

// 再导出兼容既有引用
export type { AXNode, NetworkEntry, ConsoleEntry } from '@shuvix/agent-runtime'

const CDP_VERSION = '1.3'
const pendingSnapshots = new WeakMap<WebContents, { url: string; image: Promise<NativeImage> }>()
const snapshotOwnedDebuggers = new WeakSet<WebContents>()

/** Electron 45 在从未显示的宿主上可能没有原生截图表面；改从页面的合成帧取图。 */
export function captureCompositedFrame(wc: WebContents): Promise<NativeImage> {
  const url = wc.getURL()
  const pending = pendingSnapshots.get(wc)
  if (pending)
    return pending.url === url ? pending.image : Promise.resolve(nativeImage.createEmpty())

  const capture = Promise.resolve().then(async () => {
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach(CDP_VERSION)
        snapshotOwnedDebuggers.add(wc)
      }
      const { data } = (await wc.debugger.sendCommand('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true
      })) as { data: string }
      return nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
    } finally {
      pendingSnapshots.delete(wc)
      // 若 agent 在截取中接手了同一个 debugger，它归常规的 per-tab 生命周期。
      if (snapshotOwnedDebuggers.delete(wc) && !wc.isDestroyed() && wc.debugger.isAttached()) {
        wc.debugger.detach()
      }
    }
  })
  pendingSnapshots.set(wc, { url, image: capture })
  return capture
}

const factory: CdpTabTransportFactory = {
  async attach(tabId) {
    const view = getTabView(tabId)
    if (!view) {
      throw new Error(`No browser tab "${tabId}". Use open_tab first, or list_tabs to find one.`)
    }
    const wc = view.webContents

    try {
      wc.debugger.attach(CDP_VERSION)
    } catch (err) {
      // 可能已 attach（其他地方先调用了），忽略 "Already attached"
      if (!(err instanceof Error) || !err.message.includes('Already attached')) {
        throw new Error(`Failed to attach CDP debugger: ${(err as Error).message}`)
      }
    }

    snapshotOwnedDebuggers.delete(wc)

    // 后台节流在 browserViewService 建 view 时就关掉了（构造时设，见那里的注释）。
    // 这里**不要**再调 setBackgroundThrottling —— 浏览器窗口以隐藏态起步，在它第一次
    // 显示之前翻动这个开关会永久弄坏该 webContents 的 capturePage，screenshot 工具与
    // 卡片快照会全部变成 "Current display surface not available for capture"。

    const listeners = new Set<(method: string, params: Record<string, unknown>) => void>()
    const onMessage = (_event: unknown, method: string, params: Record<string, unknown>): void => {
      for (const fn of listeners) fn(method, params)
    }
    wc.debugger.on('message', onMessage)

    // 页面崩着时 attach 的 tab 等页面回来再装防护的那个监听（见下）；断开时一并摘掉
    let onRecovered: ((event: unknown, method: string) => void) | null = null

    // 外部断开 → 清理本地状态。Electron 只在调试目标没了时发 detach，原因恒为 "target closed"
    // （页面自己 window.close()、tab 被关掉；渲染进程崩溃并不 detach —— 2026-10-08 实测，Electron 39）
    const onDetach = (_event: unknown, reason: string): void => {
      log.info(`CDP debugger detached externally (tab ${tabId}): ${reason}`)
      if (onRecovered && !wc.isDestroyed()) wc.debugger.off('message', onRecovered)
      uninstallAgentGuards(tabId)
      browserCdpManager.handleExternalDetach(
        tabId,
        reason === 'target closed' ? 'tab-closed' : 'detached'
      )
    }
    wc.debugger.once('detach', onDetach)

    // 别打扰用户的两道防护（文件选择框 / 打印），赶在 agent 的第一个动作之前装好（见 agentGuards.ts）。
    // 渲染进程已经崩了的 tab：装防护要发的 Page.enable 之类会一直挂到页面被救回来才失败（实测）——
    // 等页面回来（Inspector.targetReloadedAfterCrash，谁救的都会发）再装。崩着的时候 agent 的动作反正
    // 做不成（TabCdpSession 当场判失败）；回来之后的第一个动作会等防护装完（withAgentGuards）。
    // 已知缺口（刻意留着）：救回来的**第一个**文档自己的脚本跑在防护装好之前（e2e 实测），这一次
    // 加载里页面若自己调 window.print() 还是原生的 —— 要「先崩、agent 从没接过、agent 把它救回来、
    // 页面一加载就打印」凑齐才碰得到；堵上它得先导航到 about:blank 装好防护再回去，会多出历史记录
    if (wc.isCrashed()) {
      log.info(`Tab ${tabId} is crashed: agent guards wait until the page is reloaded`)
      const installOnRecovery = (_event: unknown, method: string): void => {
        if (method !== 'Inspector.targetReloadedAfterCrash') return
        wc.debugger.off('message', installOnRecovery)
        onRecovered = null
        void installAgentGuards(tabId, wc)
      }
      onRecovered = installOnRecovery
      wc.debugger.on('message', installOnRecovery)
    } else {
      await installAgentGuards(tabId, wc)
    }

    log.info(`CDP debugger attached (tab ${tabId})`)
    return {
      sendCommand: <T>(method: string, params?: Record<string, unknown>) =>
        wc.debugger.sendCommand(method, params) as Promise<T>,
      onEvent: (fn) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
          // 外部断开路径只走 disposeLocal（不调 detach），这里兜底摘除 debugger 监听；
          // 页面自己关掉的 tab 已销毁，碰 wc.debugger 会抛（监听随它一起没了）
          if (listeners.size === 0 && !wc.isDestroyed()) wc.debugger.off('message', onMessage)
        }
      },
      detach: async () => {
        wc.debugger.off('message', onMessage)
        wc.debugger.off('detach', onDetach)
        if (onRecovered) wc.debugger.off('message', onRecovered)
        try {
          wc.debugger.detach()
        } catch {
          // 可能已 detach，忽略
        }
        uninstallAgentGuards(tabId)
        log.info(`CDP debugger detached (tab ${tabId})`)
      }
    }
  }
}

/**
 * CDP 状态标识推送：attach/detach/拦截翻转 → renderer（BrowserCard 的 AI 接入/请求拦截标识）。
 * 桌面的 attach 刻意跨轮持久（保 network/console 缓冲），没有扩展端的原生横幅——
 * 这条事件是用户能看见"该 tab 被 agent 接入/内容可能被改写"的唯一通道。
 */
function broadcastCdpState(tabId: string): void {
  // web 客户端的浏览器管理页（没有浏览器窗口也要知道 agent 接上 / 断开了）
  noteTabStateChanged()
  const win = getBrowserHostWindow()
  if (!win || win.isDestroyed()) return
  const state = browserCdpManager.cdpState(tabId)
  win.webContents.send('browser-view:tab-cdp-state', {
    tabId,
    cdpAttached: state.attached,
    cdpIntercepting: state.intercepting
  })
}

/**
 * 应用级单例；tab 关闭 / app 退出时由 browserViewService 调 detach/detachAll。
 * 采集变了（新请求、新控制台消息）告诉停靠区「Agent」页签（agentDevtools.ts）。
 */
export const browserCdpManager = new CdpAttachManager(factory, broadcastCdpState, (tabId) =>
  noteAgentCaptureChange(tabId)
)
