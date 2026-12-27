/**
 * 桌面通知端口 —— 把共享决策器（`@shuvix/agent-runtime` 的 notification/）接到 Electron 上。
 *
 * 这里只做四件宿主才知道的事，「什么时候该弹」一概不管（那在决策器里，两端共用）：
 *  1. **怎么弹** —— `new Notification().show()`，按 key 维护活体以便撤回。
 *  2. **用户在看哪** —— 渲染进程按窗口上报当前会话（`reportActiveSession`），
 *     叠加 `win.isFocused()` 实时判定。主进程自己是不知道 activeSessionId 的，
 *     而判定又不能放渲染层：macOS 关窗不退出应用，agent 照跑，那时压根没有渲染进程，
 *     恰恰是最该通知的时候。
 *  3. **会话叫什么** —— sessionRecords。
 *  4. **开关** —— 每类一个（`notificationSettingKey`），实时读，缺省开。
 *
 * 点击行为本期只有一个：把对应会话拉到眼前（悬浮窗优先，其次主窗；主窗已销毁就重建，
 * 会话 id 先存着等渲染就绪来取）。通知内的允许/拒绝按钮留待后续，见
 * `@shuvix/chat-protocol/notification` 的文件头注。
 */
import { app, BrowserWindow, Notification } from 'electron'
import { join } from 'path'
import { createNotificationCenter, type NotificationCenter } from '@shuvix/agent-runtime'
import {
  notificationSettingKey,
  type AgentNotification,
  type AgentNotificationKind
} from '@shuvix/chat-protocol/notification'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import { isChromeTabSessionSettings } from '@shuvix/chat-protocol/chromeTabSession'
import { sessionRecords } from './sessionRecords'
import { settingsDao } from '../dao/settingsDao'
import { focusFloating, isPinned } from './pinnedChatService'
import { t } from '../i18n'
import { createLogger } from '../logger'
import { isHeadless } from '../utils/headless'
import { noteNetworkShown, noteShown, setWindowInFrontChecker } from './sessionPresence'

const log = createLogger('Notification')

/** 通知图标：macOS 忽略此项（恒用应用图标），Windows/Linux 需要显式给 */
const ICON_PATH = join(__dirname, '../../resources/icon.png')

export interface NotificationServiceDeps {
  /** 主窗口句柄（可能为 null / 已销毁） */
  getMainWindow: () => BrowserWindow | null
  /** 主窗口不在时重建 —— 通知点击要能把关掉的窗口拉回来 */
  ensureMainWindow: () => void
}

let deps: NotificationServiceDeps | null = null
let center: NotificationCenter | null = null
/** 失败通知正文的来源（PIN-08）：会话信号接线装上时登记（从投影读最后一条错误行） */
let runErrorTextSource: ((sessionId: string) => string | undefined) | null = null

/** 会话信号接线登记失败文本的来源（`services/sessionSignals`） */
export function setRunErrorTextSource(
  source: ((sessionId: string) => string | undefined) | null
): void {
  runErrorTextSource = source
}

/** 活体通知：key → Notification，用于「同 key 覆盖」与撤回 */
const live = new Map<string, Notification>()

/** webContents.id → 该窗口当前展示的会话（渲染进程上报） */
const activeSessionByWindow = new Map<number, string | null>()

/** 主窗重建期间暂存的跳转目标 —— 渲染就绪后由 `consumePendingOpenSession` 取走 */
let pendingOpenSessionId: string | null = null

function windowOf(webContentsId: number): BrowserWindow | null {
  const win = BrowserWindow.getAllWindows().find((w) => {
    if (w.isDestroyed()) return false
    return w.webContents.id === webContentsId
  })
  return win ?? null
}

/** 用户此刻正看着这个会话吗：某个存活窗口在展示它**且**该窗口处于焦点 */
function isForeground(sessionId: string): boolean {
  let foreground = false
  for (const [webContentsId, shown] of activeSessionByWindow) {
    const win = windowOf(webContentsId)
    if (!win) {
      activeSessionByWindow.delete(webContentsId) // 窗口没了，顺手清理
      continue
    }
    if (shown === sessionId && win.isFocused()) foreground = true
  }
  return foreground
}

function notificationEnabled(kind: AgentNotificationKind): boolean {
  // 缺省开：设置里没这一项时视为开启（与其它布尔设置一致，'false' 才是关）
  return settingsDao.findByKey(notificationSettingKey(kind)) !== 'false'
}

/**
 * 把会话拉到用户眼前，并切到它。也是浏览器窗口提示条上「查看对话」的去处（用户自己点的）。
 */
export function focusSession(sessionId: string): void {
  // 悬浮窗优先：会话被 pin 出去了，用户期待的是那个窗口，而不是主窗切过去
  if (isPinned(sessionId)) {
    focusFloating(sessionId)
    return
  }

  const win = deps?.getMainWindow() ?? null
  if (!win || win.isDestroyed()) {
    // macOS 关窗后应用仍在跑 —— 重建窗口，会话 id 交给渲染就绪后来取
    pendingOpenSessionId = sessionId
    deps?.ensureMainWindow()
    return
  }

  if (win.isMinimized()) win.restore()
  win.show()
  // macOS 上单靠 win.focus() 不会把应用抢到前台
  if (process.platform === 'darwin') app.focus({ steal: true })
  win.focus()
  win.webContents.send('notification:open-session', sessionId)
}

function show(notification: AgentNotification): void {
  // 无头运行（服务器上没有桌面）：不弹，记一行日志
  if (isHeadless()) {
    log.info(`通知（无头运行，不弹）: kind=${notification.kind} session=${notification.sessionId}`)
    return
  }
  if (!Notification.isSupported()) return
  // 同 key 覆盖：先撤旧的，避免通知中心里堆同一件事的历史版本
  live.get(notification.key)?.close()
  live.delete(notification.key)

  const native = new Notification({
    title: notification.title,
    body: notification.body,
    icon: ICON_PATH
  })
  native.on('click', () => {
    // macOS 点击只收起横幅，通知中心里还留着 —— 显式关掉
    native.close()
    live.delete(notification.key)
    center?.sessionOpened(notification.sessionId)
    focusSession(notification.sessionId)
  })
  native.on('close', () => {
    if (live.get(notification.key) === native) live.delete(notification.key)
  })
  live.set(notification.key, native)
  native.show()
  log.info(`通知: kind=${notification.kind} session=${notification.sessionId}`)
}

function dismiss(key: string): void {
  live.get(key)?.close()
  live.delete(key)
}

/**
 * 由 main-entry 在窗口创建后调用（依赖注入窗口句柄，避免 service → main-entry 反向依赖）。
 *
 * 幂等：createWindow 会重复执行（macOS 关窗后从 dock 重开、通知点击拉回窗口），
 * 但决策器持有子会话血缘与未撤回的通知 key，重建一次就全丢了 —— 只刷新窗口句柄。
 */
export function initNotificationService(injected: NotificationServiceDeps): void {
  deps = injected
  // 已读的「桌面窗口那一半」：窗口展示着它且有焦点（与通知的判定同一条）
  setWindowInFrontChecker(isForeground)
  if (center) return
  center = createNotificationCenter({
    notifier: { show, dismiss },
    isForeground,
    sessionTitle: (sessionId) => sessionRecords.findById(sessionId)?.title,
    enabled: notificationEnabled,
    runErrorText: (sessionId) => runErrorTextSource?.(sessionId),
    quietRunEnd: (sessionId) => quietRunEndReader?.(sessionId) === true,
    t: (key, vars) => t(key, vars),
    logger: { warn: (message) => log.warn(message) }
  })
}

/**
 * 会话是不是 Chrome 标签页会话（记一次就够：`chromeTab` 创建那一刻定死，会话 id 不复用）。
 * 事件是逐 token 来的，不能每条都读一次库。
 */
const chromeTabSessions = new Map<string, boolean>()
/** 记这么多条就整个清掉重记 —— 会话 id 不复用，只进不出的表会跟着进程一直长 */
const CHROME_TAB_CACHE_LIMIT = 1000

function isChromeTabSession(sessionId: string): boolean {
  let known = chromeTabSessions.get(sessionId)
  if (known === undefined) {
    known = isChromeTabSessionSettings(sessionRecords.pickSettings(sessionId, ['chromeTab']))
    if (chromeTabSessions.size >= CHROME_TAB_CACHE_LIMIT) chromeTabSessions.clear()
    chromeTabSessions.set(sessionId, known)
  }
  return known
}

/** 会话是不是知识库管理员会话（创建时定死；作为 ephemeral 之外的纵深防御，避免任何管理员会话弹通知） */
const librarianSessions = new Map<string, boolean>()

function isKnowledgeLibrarianSession(sessionId: string): boolean {
  let known = librarianSessions.get(sessionId)
  if (known === undefined) {
    known = Boolean(sessionRecords.findById(sessionId)?.settings.knowledgeLibrarian)
    if (librarianSessions.size >= CHROME_TAB_CACHE_LIMIT) librarianSessions.clear()
    librarianSessions.set(sessionId, known)
  }
  return known
}

/**
 * 这条会话的事 / 询问该不该进桌面通知：Chrome 标签页会话的对话在 Chrome 侧边栏里 —— 用户在那边看着、
 * 在那边答询问；桌面通知的点击只会把人拽进一个根本不列这条会话的窗口。内存会话（从系统打开的 md
 * 窗口、知识库管理员临时会话）同理：对话不在主窗口会话列表里；删掉之后迟到的事件也一样。
 */
function notifiable(sessionId: string): boolean {
  if (sessionRecords.isEphemeral(sessionId) || sessionRecords.wasEphemeral(sessionId)) return false
  if (isChromeTabSession(sessionId)) return false
  if (isKnowledgeLibrarianSession(sessionId)) return false
  return true
}

export function notifyOnChatEvent(event: ChatEvent): void {
  if (!notifiable(event.sessionId)) return
  center?.handleEvent(event)
}

/**
 * 询问的入口（P3-08：询问不再是 ChatEvent，会话信号接线从 `subscribeInputs` 喂进来）。与事件那一路
 * 同一道过滤 —— 绕开它，Chrome 标签页会话的询问就会弹到桌面上（F7）
 */
export function notifyAskRaised(sessionId: string, request: InputRequest): void {
  if (!notifiable(sessionId)) return
  center?.askRaised(sessionId, request)
}

/** 「这一轮正常收尾不弹完成」的读口（goalService 在 main 入口登记，见 NotificationCenterDeps.quietRunEnd） */
let quietRunEndReader: ((sessionId: string) => boolean) | null = null

export function setQuietRunEndReader(reader: ((sessionId: string) => boolean) | null): void {
  quietRunEndReader = reader
}

/** 询问落定（答了 / 取消 / 会话关了）→ 撤回它的通知 */
export function notifyAskResolved(sessionId: string, requestId: string): void {
  if (!notifiable(sessionId)) return
  center?.askResolved(sessionId, requestId)
}

/**
 * 渲染进程上报：该窗口当前展示的会话（null = 无会话，如设置窗口）。`webContentsId` 为 null = 没有窗口的客户端
 * （局域网里的浏览器）：不进「窗口 → 会话」表（没有焦点可言，从不算前台），只撤掉该会话名下的通知
 */
export function reportActiveSession(
  webContentsId: number | null,
  sessionId: string | null,
  network?: { clientId: string; visible: boolean }
): void {
  if (webContentsId !== null) activeSessionByWindow.set(webContentsId, sessionId)
  if (network) noteNetworkShown(network.clientId, sessionId, network.visible)
  // 用户已经看到它了，该会话名下挂着的通知就没意义了
  if (sessionId) center?.sessionOpened(sessionId)
  // 已读（docs/inbox-read-state-design.md §3）：这一刻它真在用户眼前才算读过 —— 桌面窗口看焦点，
  // 浏览器 / 手机看它自己报的可见（sessionPresence）
  noteShown(sessionId)
}

/** 渲染进程初始化时取走待跳转会话（主窗刚被通知点击重建的情形），取后即清 */
export function consumePendingOpenSession(): string | null {
  const sessionId = pendingOpenSessionId
  pendingOpenSessionId = null
  return sessionId
}
