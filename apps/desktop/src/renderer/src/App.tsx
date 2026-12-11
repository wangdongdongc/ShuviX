import { useEffect, useMemo, useRef } from 'react'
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
import { hostMediaResolver } from './host/hostMedia'
import { useCompactLayout } from './mobile/useCompactLayout'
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
  /** 中屏（iPad 竖屏 / 分屏 / 桌面窄窗）：侧栏改为带遮罩的侧滑抽屉，不挤对话列 */
  const drawerSidebar = useDrawerSidebar()
  const coarsePointer = useCoarsePointer()
  const noHover = useNoHover()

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

  // 设置窗口：只渲染设置面板；主窗口：侧边栏（宽屏推挤 / 中屏浮层抽屉）+ 聊天区 + 预览面板
  const closeDrawer = (): void => {
    useSharedSidebarStore.getState().setOpen(false)
  }
  const content = isSettingsWindow ? (
    <SettingsPanel stacked={compact} />
  ) : compact ? (
    <MobileShell />
  ) : (
    <div className="relative flex h-full bg-bg-primary">
      {drawerSidebar ? (
        <>
          {isSidebarOpen && (
            <div
              data-sidebar-backdrop=""
              className="fixed inset-0 z-30 bg-black/35 transition-opacity"
              onClick={closeDrawer}
              aria-hidden="true"
            />
          )}
          <div
            data-sidebar-drawer=""
            className={`fixed inset-y-0 left-0 z-40 w-[min(300px,82vw)] bg-bg-primary shadow-2xl border-r border-border-secondary/50 transition-transform duration-200 ease-out ${
              isSidebarOpen ? 'translate-x-0' : '-translate-x-full pointer-events-none'
            }`}
          >
            <Sidebar onOpenSession={closeDrawer} />
          </div>
        </>
      ) : (
        <>
          <div
            className={`flex-shrink-0 overflow-hidden ${isSidebarResizing ? '' : 'transition-[width] duration-200 ease-in-out'}`}
            style={{ width: isSidebarOpen ? sidebarWidth : 0 }}
          >
            <div className="h-full" style={{ width: sidebarWidth }}>
              <Sidebar chatVisible={pinnedMode !== 'placeholder'} />
            </div>
          </div>
          {isSidebarOpen && <SidebarResizeHandle />}
        </>
      )}
      {/* 聊天区列：上为聊天区，下为底部栏（终端） */}
      <div
        {...{ [CHAT_CONTAINER_ATTR]: true }}
        className="flex flex-1 flex-col min-w-0 bg-bg-primary"
      >
        <div className="flex-1 min-h-0">
          <ChatView pinnedMode={pinnedMode} />
        </div>
        {isBottomOpen && <BottomPanel />}
      </div>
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
