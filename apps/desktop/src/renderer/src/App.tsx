import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useChatStore } from '@shuvix/chat-ui'
import { useSettingsStore } from './stores/settingsStore'
import { CHAT_CONTAINER_ATTR } from './stores/browserStore'
import { useSidebarStore } from './stores/sidebarStore'
import { usePinChatStore } from './stores/pinChatStore'
import { Sidebar } from './components/sidebar/Sidebar'
import { SidebarResizeHandle } from './components/sidebar/SidebarResizeHandle'
import { ChatView } from './components/chat/ChatView'
import { PinnedChatShell } from './components/chat/PinnedChatShell'
import { WidgetWindowShell } from './components/widget/WidgetWindowShell'
import { BrowserWindowShell } from './components/browser/BrowserWindowShell'
import { BrowserManagerShell } from './components/browser/BrowserManagerShell'
import { MarkdownWindowShell } from './components/notebook/MarkdownWindowShell'
import { FilePreviewWindowShell } from './components/preview/FilePreviewWindowShell'
import { BottomPanel } from './components/terminal/BottomPanel'
import { useBottomPanelStore } from './stores/bottomPanelStore'
import { SettingsPanel } from './components/settings/SettingsPanel'
import { useAppInit } from './hooks/useAppInit'
import { usePinChatSync } from './hooks/usePinChatSync'
import {
  useCoarsePointer,
  useDrawerSidebar,
  useNoHover,
  useVisualViewportHeight
} from './hooks/useInputCapabilities'
import { ChatHostProvider, MediaUrlProvider } from '@shuvix/chat-ui'
import {
  ContextMenuProvider,
  useSidebarStore as useSharedSidebarStore,
  type ContextMenuRenderer
} from '@shuvix/app-shell'
import { useSettingsChatHost } from './host/settingsChatHost'
import { SessionRuntime } from './host/SessionRuntime'
import { hostMediaResolver, isWebHost } from './host/hostMedia'
import { useCompactLayout } from './mobile/useCompactLayout'
import { useTopTrailingOnlyStatusBar, useVerticalBarEdge } from './mobile/useVerticalBarEdge'
import { useSuppressNativeVerticalRail } from './mobile/nativeRailBridge'
import { useDialogOverlay } from './components/browser/useDialogOverlay'
import { MobileShell } from './mobile/MobileShell'
import { installLongPressContextMenu } from './mobile/longPress'

/** 根据 URL hash 判断当前窗口类型 */
const isSettingsWindow = window.location.hash.startsWith('#settings')
const isPinnedWindow = window.location.hash.startsWith('#pinned-chat')
const isWidgetWindow = window.location.hash.startsWith('#widget-window')
const isBrowserWindow = window.location.hash.startsWith('#browser-window')
/** web 客户端的浏览器管理页（只在浏览器里开；桌面应用没有入口） */
const isBrowserManager = /^#browser-manager(?:[?/]|$)/.test(window.location.hash)
const isMarkdownWindow = window.location.hash.startsWith('#markdown-window')
const isFilePreviewWindow = window.location.hash.startsWith('#file-preview')

/** 桌面原生右键菜单渲染器（Electron Menu.popup，于光标处弹出，故忽略 position） */
const nativeContextMenu: ContextMenuRenderer = async (items) =>
  (await window.api.contextMenu.popup({ items })).actionId

/** 浏览器里的 web 客户端没有原生菜单：交给 ContextMenuProvider 自带的 DOM 菜单（undefined = 用它） */
const contextMenuRenderer: ContextMenuRenderer | undefined =
  window.api.app.platform === 'web' ? undefined : nativeContextMenu

/** 主窗口里切到一条会话（与侧栏点选同一个入口：悬浮着的会话这里只是占位，把它的窗口带到前面） */
function openInMainView(sessionId: string): void {
  useChatStore.getState().setActiveSessionId(sessionId)
  if (usePinChatStore.getState().pinnedSessionIds.has(sessionId)) {
    void window.api.pinChat.focus(sessionId)
  }
}

/**
 * 应用主入口
 * 根据 hash 区分八种渲染：
 * - 设置窗口（#settings）
 * - 悬浮聊天窗口（#pinned-chat）
 * - Widget 独立窗口（#widget-window）
 * - 浏览器独立窗口（#browser-window）
 * - 浏览器管理页（#browser-manager：web 客户端里管理那台电脑上的内置浏览器）
 * - md 协作编辑窗口（#markdown-window：从系统打开，或在应用里点开的 md）
 * - 文件预览窗口（#file-preview：在应用里点开的其余可预览文件）
 * - 主窗口（侧边栏 + 聊天区 + 右侧面板）
 *
 * 核心流程由三个 hook 分别承担：
 * - useAppInit()         应用级初始化（设置、提供商、会话列表）
 * - useSessionInit()     会话级初始化（消息加载、Agent 创建、元信息同步）
 * - useAgentEvents()     Agent 流式事件分发
 */
function App(): React.JSX.Element {
  // 悬浮窗口由 PinnedChatShell 自己管初始化钩子，主流程跳出
  if (isPinnedWindow) {
    return <PinnedChatShell />
  }

  // Widget 独立窗口：仅加载设置的最小 shell，不进入主流程
  if (isWidgetWindow) {
    return <WidgetWindowShell />
  }

  // 浏览器独立窗口：网格卡片墙，同样只加载设置
  if (isBrowserWindow) {
    return <BrowserWindowShell />
  }

  // 浏览器管理页：标签页与设置，同样只加载设置
  if (isBrowserManager) {
    return <BrowserManagerShell />
  }

  // 从系统打开的 md 窗口：笔记本会话（编辑器 + 输入卡片），内存会话随窗口销毁
  if (isMarkdownWindow) {
    return <MarkdownWindowShell />
  }

  // 文件预览窗口：只读 FilePreview，只加载设置
  if (isFilePreviewWindow) {
    return <FilePreviewWindowShell />
  }

  return <MainOrSettings />
}

function MainOrSettings(): React.JSX.Element {
  const { activeSessionId } = useChatStore()
  const { theme, darkTheme, lightTheme, fontSize } = useSettingsStore()
  const isSidebarOpen = useSidebarStore((s) => s.isOpen)
  const sidebarWidth = useSidebarStore((s) => s.width)
  const isSidebarResizing = useSidebarStore((s) => s.isResizing)
  const pinnedSessionIds = usePinChatStore((s) => s.pinnedSessionIds)
  const isBottomOpen = useBottomPanelStore((s) => s.isOpen)
  /** 浏览器里的 web 客户端开在窄屏上（手机）：换成手机布局；桌面应用的窗口恒为 false */
  const compact = useCompactLayout()
  /** 中屏（iPhone Duo 展开态 / iPad 竖屏 / 桌面窄窗）：默认收起侧栏，展开时仍为两列并排 */
  const drawerSidebar = useDrawerSidebar()
  const topTrailingOnlyStatusBar = useTopTrailingOnlyStatusBar()
  const verticalBarEdge = useVerticalBarEdge()
  const coarsePointer = useCoarsePointer()
  const noHover = useNoHover()

  const [settingsOverlayOpen, setSettingsOverlayOpen] = useState(false)
  // 任意 `.dialog-overlay` 弹窗开着时都临时隐藏原生控制轨，避免原生按钮浮在弹窗之上（或抢走弹窗内点击）
  const dialogOverlayOpen = useDialogOverlay()
  useSuppressNativeVerticalRail(settingsOverlayOpen || dialogOverlayOpen)

  // iOS 原生壳在非紧凑布局（如 iPhone Duo 展开态 / iPad）无法开独立窗口或新标签页：
  // 通过 `shuvix-open-settings-overlay` 在当前页内弹出设置面板（不影响桌面与浏览器）
  useEffect(() => {
    if (!isWebHost) return
    const onOpen = (ev: Event): void => {
      const tab = (ev as CustomEvent<{ tab?: string }>).detail?.tab
      if (typeof tab === 'string' && tab.length > 0) {
        useSettingsStore
          .getState()
          .setActiveSettingsTab(
            tab as Parameters<
              ReturnType<typeof useSettingsStore.getState>['setActiveSettingsTab']
            >[0]
          )
      }
      useSharedSidebarStore.getState().setOpen(false)
      setSettingsOverlayOpen(true)
    }
    window.addEventListener('shuvix-open-settings-overlay', onOpen)
    return () => window.removeEventListener('shuvix-open-settings-overlay', onOpen)
  }, [])

  // ========== 核心流程 hook ==========
  useAppInit()
  usePinChatSync()
  useVisualViewportHeight()

  // 触屏大屏（iPad 等，未进 MobileShell）：全局挂载「长按 = 右键」，让所有 onContextMenu 菜单触手可及
  useEffect(() => {
    if (!coarsePointer || compact) return
    return installLongPressContextMenu(document)
  }, [coarsePointer, compact])

  // 旋转到竖屏 / 缩到中屏宽度时，侧栏自动收起（记住自动收起前的状态）；
  // 扩回宽屏 / 横屏时自动恢复，避免临时窄窗把桌面侧栏永久关掉
  const autoClosedForDrawerRef = useRef(false)
  useEffect(() => {
    if (drawerSidebar) {
      if (useSharedSidebarStore.getState().isOpen) {
        autoClosedForDrawerRef.current = true
        useSharedSidebarStore.getState().setOpen(false)
      }
    } else if (autoClosedForDrawerRef.current) {
      autoClosedForDrawerRef.current = false
      useSharedSidebarStore.getState().setOpen(true)
    }
  }, [drawerSidebar])

  // 把宿主状态（外观 / 模型选择 / 语音）适配成 chat-ui 的注入值。主窗口（连同手机布局）能切去别的会话：
  // 对话里建出的新会话（从某条回复分支）建好就切过去 —— 悬浮窗 / md 窗口钉在一条会话上，不给这一项
  // 无悬停设备（iPad / 手机）自动关闭基于 hover 唤醒的专注模式淡化，防止侧栏和顶栏永远灰着醒不过来
  const settingsHost = useSettingsChatHost()
  const chatHost = useMemo(
    () => ({
      ...settingsHost,
      appearance: noHover
        ? { ...settingsHost.appearance, focusMode: false }
        : settingsHost.appearance,
      openSession: openInMainView
    }),
    [settingsHost, noHover]
  )

  // ========== 外观 ==========

  /** 字体大小：设置 CSS 变量供全局使用 */
  useEffect(() => {
    document.documentElement.style.setProperty('--app-font-size', `${fontSize}px`)
  }, [fontSize])

  /** 主题切换：根据 theme 模式 + darkTheme/lightTheme 设置 data-theme 属性 */
  useEffect(() => {
    const resolveThemeId = (mode: 'dark' | 'light'): string =>
      mode === 'dark' ? darkTheme : lightTheme

    const applyTheme = (mode: 'dark' | 'light'): void => {
      document.documentElement.setAttribute('data-theme', resolveThemeId(mode))
    }

    if (theme === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      applyTheme(mq.matches ? 'dark' : 'light')
      const handler = (e: MediaQueryListEvent): void => applyTheme(e.matches ? 'dark' : 'light')
      mq.addEventListener('change', handler)
      return () => mq.removeEventListener('change', handler)
    } else {
      applyTheme(theme)
      return undefined
    }
  }, [theme, darkTheme, lightTheme])

  // ========== 渲染 ==========

  // 主窗口 ChatView 模式：当前 active session 正在悬浮 → 显示占位态
  const pinnedMode =
    activeSessionId && pinnedSessionIds.has(activeSessionId) ? 'placeholder' : undefined

  // 设置窗口：只渲染设置面板；主窗口：侧边栏（两列并排，中屏默认收起）+ 聊天区 + 预览面板
  const effectiveSidebarWidth = drawerSidebar ? Math.min(sidebarWidth, 260) : sidebarWidth
  // iPhone Duo 展开横屏（verticalBarEdge !== 'none'）时，对应侧由 VerticalRail 承接，
  // 外层不再重复加该侧 padding 截断顶栏/横幅/底栏与居中输入框。
  const webOuterHorizontalSafeStyle: React.CSSProperties | undefined = isWebHost
    ? {
        paddingRight:
          verticalBarEdge === 'trailing'
            ? undefined
            : 'var(--shuvix-safe-right, env(safe-area-inset-right, 0px))',
        paddingLeft:
          verticalBarEdge === 'leading'
            ? undefined
            : 'var(--shuvix-safe-left, env(safe-area-inset-left, 0px))'
      }
    : undefined
  const webSidebarColumnSafeStyle: React.CSSProperties | undefined = isWebHost
    ? {
        paddingTop:
          'var(--shuvix-safe-top-leading, var(--shuvix-safe-top, env(safe-area-inset-top, 0px)))',
        paddingBottom: 'min(var(--shuvix-safe-bottom, env(safe-area-inset-bottom, 0px)), 12px)'
      }
    : undefined
  const webChatColumnSafeStyle: React.CSSProperties | undefined = isWebHost
    ? {
        paddingTop: topTrailingOnlyStatusBar
          ? 'var(--shuvix-safe-top-leading, var(--shuvix-safe-top, env(safe-area-inset-top, 0px)))'
          : 'var(--shuvix-safe-top, env(safe-area-inset-top, 0px))',
        paddingBottom: 'var(--shuvix-safe-bottom, env(safe-area-inset-bottom, 0px))'
      }
    : undefined

  const content = isSettingsWindow ? (
    <SettingsPanel stacked={compact} />
  ) : compact ? (
    <MobileShell />
  ) : (
    <div
      data-app-shell=""
      className="relative flex h-full bg-bg-primary"
      style={webOuterHorizontalSafeStyle}
    >
      <div
        className={`flex-shrink-0 overflow-hidden ${isWebHost ? 'bg-bg-secondary/50' : ''} ${isSidebarResizing ? '' : 'transition-[width] duration-200 ease-in-out'}`}
        style={{ width: isSidebarOpen ? effectiveSidebarWidth : 0 }}
      >
        <div
          data-sidebar-frame=""
          className="h-full"
          style={{ width: effectiveSidebarWidth, ...webSidebarColumnSafeStyle }}
        >
          <Sidebar chatVisible={pinnedMode !== 'placeholder'} />
        </div>
      </div>
      {isSidebarOpen && !drawerSidebar && <SidebarResizeHandle />}
      {/* 聊天区列：上为聊天区，下为底部栏（终端） */}
      <div
        {...{ [CHAT_CONTAINER_ATTR]: true }}
        className="flex flex-1 flex-col min-w-0 bg-bg-primary"
        style={webChatColumnSafeStyle}
      >
        <div className="flex-1 min-h-0">
          <ChatView pinnedMode={pinnedMode} />
        </div>
        {isBottomOpen && <BottomPanel />}
      </div>
      {settingsOverlayOpen && (
        <div
          data-settings-overlay=""
          className="fixed inset-0 z-50 flex flex-col bg-bg-primary"
          style={
            isWebHost
              ? { paddingLeft: 'var(--shuvix-safe-left, env(safe-area-inset-left, 0px))' }
              : undefined
          }
        >
          <SettingsPanel
            headerRight={
              <button
                type="button"
                onClick={() => setSettingsOverlayOpen(false)}
                aria-label="Close"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-bg-hover hover:text-text-primary active:bg-bg-active"
              >
                <X size={18} />
              </button>
            }
          />
        </div>
      )}
    </div>
  )

  // 会话级初始化 + Agent 事件分发需在 ChatHostProvider 之下运行（useSessionInit/useAgentEvents 读注入值）
  // MediaUrlProvider 提到这一层：工具卡片里「模型收到的那张图」也要解析本地文件 URL，
  // 它在对话流内，够不着 ChatView 里那个只包会话面板的 provider
  return (
    <ChatHostProvider value={chatHost}>
      <MediaUrlProvider value={hostMediaResolver}>
        <SessionRuntime sessionId={activeSessionId} />
        <ContextMenuProvider render={contextMenuRenderer}>{content}</ContextMenuProvider>
      </MediaUrlProvider>
    </ChatHostProvider>
  )
}

export default App
