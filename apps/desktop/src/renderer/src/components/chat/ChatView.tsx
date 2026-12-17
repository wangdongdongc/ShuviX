import { getSessionChannelApi, getHostApi } from '@shuvix/chat-ui'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  FolderOpen,
  PanelBottom,
  PanelLeft,
  PictureInPicture2,
  Pin,
  PinOff,
  SlidersHorizontal,
  X
} from 'lucide-react'
import { useChatStore } from '@shuvix/chat-ui'
import { useSidebarStore } from '../../stores/sidebarStore'
import { useBottomPanelStore } from '../../stores/bottomPanelStore'
import { resolveCurrentSessionTerminalTarget, useTerminalStore } from '../../stores/terminalStore'
// 会话面板真源在 @shuvix/app-shell；经桌面接线文件导入以确保宽度持久化订阅被加载
import '../../stores/sessionPanelStore'
import {
  WelcomeView,
  ChatBody,
  FilesPanel,
  MediaUrlProvider,
  PanelToggleButton,
  SessionConfigDialog,
  SessionPanel,
  SessionToolbar,
  StatusBanner,
  useSessionPanelReveal
} from '@shuvix/app-shell'
import { EmptySessionHint } from './WelcomeView'
import { BotBindingChip } from './BotBindingChip'
import { AgentProfileChip } from './AgentProfileChip'
import { BrowserWindowButton } from './BrowserWindowButton'
import { NotebookSessionView } from '../notebook/NotebookSessionView'
import { subscribeAgentMonitor, useAgentMonitorStore } from '../../stores/agentMonitorStore'
import { hostMediaResolver } from '../../host/hostMedia'
import { useOverlaySessionPanel } from '../../hooks/useInputCapabilities'
import { useTopTrailingOnlyStatusBar, useVerticalBarEdge } from '../../mobile/useVerticalBarEdge'
import {
  useNativeVerticalRail,
  useSuppressNativeVerticalRail,
  type NativeRailSpec
} from '../../mobile/nativeRailBridge'
import { VerticalRail, VerticalRailAction, VerticalRailCapsule } from '../../mobile/VerticalRail'
import { useSessionPanelStore } from '../../stores/sessionPanelStore'

/**
 * 聊天主视图（桌面外壳）—— 经共享 <ChatBody> 渲染顶栏 + 欢迎/笔记本/对话三态，
 * 桌面专属的状态横幅 / 会话配置弹窗 / 悬浮窗占位经其插槽注入。
 *
 * pinnedMode:
 * - undefined: 默认主窗口形态
 * - 'floating': 在悬浮窗口里渲染，header 精简为标题 + 置顶 +（有子代理时）右面板开关 + 关闭 X
 * - 'placeholder': 当前会话已被悬浮，正文替换为占位提示（恢复 / 聚焦悬浮窗）
 */
interface ChatViewProps {
  pinnedMode?: 'floating' | 'placeholder'
}

export function ChatView({ pinnedMode }: ChatViewProps = {}): React.JSX.Element {
  const { t } = useTranslation()
  const { activeSessionId } = useChatStore()
  const [showSessionConfig, setShowSessionConfig] = useState(false)

  const toggleSidebar = useSidebarStore((s) => s.toggle)
  const isSidebarOpen = useSidebarStore((s) => s.isOpen)
  const isBottomOpen = useBottomPanelStore((s) => s.isOpen)
  /** 顶栏「底部栏（终端）」开关：首次打开且无终端时自动跟随当前会话运行环境新建一个 */
  const toggleBottomPanel = useCallback(() => {
    const bottom = useBottomPanelStore.getState()
    if (!bottom.isOpen && useTerminalStore.getState().tabs.length === 0) {
      useTerminalStore.getState().createTab(resolveCurrentSessionTerminalTarget())
    }
    bottom.toggle()
  }, [])

  // 浏览器里的 web 客户端（server mode phase C / D）：拿到的是整张通道表，只藏起开窗的那两样 —— 悬浮窗与
  // 内置浏览器窗口在这台电脑上开窗，浏览器里没有它们。右侧面板（Widget / 日历 / Agents）在浏览器里照样能用
  // （widget 经网络服务转发，点开在新标签页里）
  const isWeb = getSessionChannelApi().app.platform === 'web'
  const isMac = getSessionChannelApi().app.platform === 'darwin'
  const overlaySessionPanel = useOverlaySessionPanel()
  const topTrailingOnlyStatusBar = useTopTrailingOnlyStatusBar()
  const verticalBarEdge = useVerticalBarEdge()
  // iPhone Duo 展开横屏（verticalBarEdge !== 'none'）：窗口与会话主操作统一放进侧边竖向控制轨，
  // 顶栏保持极简只留标题；展开竖屏（topTrailingOnlyStatusBar）则把按钮簇前置到左上角避让右上状态环。
  const useDesktopVerticalRail = verticalBarEdge !== 'none' && pinnedMode !== 'floating'
  const leadingHeaderActions = topTrailingOnlyStatusBar && !useDesktopVerticalRail
  const sessionPanelActiveTool = useSessionPanelStore((s) =>
    activeSessionId ? (s.openBySession[activeSessionId] ?? null) : null
  )

  // agent 监控轮询订阅（全局引用计数）：会话视图常驻，驱动横幅上的 profile 标记。
  // 订阅放这里而非 chip 内 —— chip 只在 root entry 出现后渲染，由它自持订阅则新会话
  // 永远等不到第一次拉取。
  useEffect(() => subscribeAgentMonitor(), [])
  // 标记可见性：与 agent 运行时绑定 —— monitor 列表里存在本会话的 root entry 才出现
  const profileChipVisible = useAgentMonitorStore((s) =>
    activeSessionId
      ? s.entries.some((e) => e.kind === 'root' && e.agentId === activeSessionId)
      : false
  )

  // 揭示信号 → 会话面板（任务揭示；共享 hook）。悬浮占位态不响应。
  // 文件预览不进任何面板：useFilePreviewBridge 交主进程开独立窗口
  const isFloating = pinnedMode === 'floating'
  useSessionPanelReveal(pinnedMode !== 'placeholder')

  /** 悬浮窗"始终置顶"状态 —— 仅 floating 模式下使用 */
  const [alwaysOnTop, setAlwaysOnTopState] = useState(true)
  useEffect(() => {
    if (pinnedMode !== 'floating' || !activeSessionId) return
    let cancelled = false
    getHostApi()
      ?.pinChat.getAlwaysOnTop(activeSessionId)
      .then(({ alwaysOnTop }) => {
        if (!cancelled) setAlwaysOnTopState(alwaysOnTop)
      })
    return () => {
      cancelled = true
    }
  }, [pinnedMode, activeSessionId])
  const handleToggleAlwaysOnTop = useCallback(async () => {
    if (!activeSessionId) return
    const next = !alwaysOnTop
    const res = await getHostApi()?.pinChat.setAlwaysOnTop({
      sessionId: activeSessionId,
      value: next
    })
    if (res) setAlwaysOnTopState(res.alwaysOnTop)
  }, [activeSessionId, alwaysOnTop])

  /**
   * 顶栏右侧最左段：会话工具栏（Files / Preview / Sub-agent / 后台任务）+ 一道竖线，
   * 与其后的窗口控制簇（悬浮/侧栏/终端/右面板）分开 —— 前者管会话内容，后者管窗口。
   * 无会话 / 悬浮占位时整段消失。
   */
  const sessionTools =
    pinnedMode !== 'placeholder' && activeSessionId ? (
      <>
        <SessionToolbar sessionId={activeSessionId} />
        <div className="w-px h-4 bg-border-secondary/60 mx-1" />
      </>
    ) : null

  /** 顶栏右侧按钮簇（桌面专属：pin/悬浮/浏览器/侧栏开关），按模式切换 */
  const rightActions =
    pinnedMode === 'floating' ? (
      <>
        {sessionTools}
        <button
          onClick={handleToggleAlwaysOnTop}
          className={`h-9 w-9 flex items-center justify-center rounded-lg transition-colors active:bg-bg-active/70 ${
            alwaysOnTop
              ? 'text-accent hover:text-accent hover:bg-accent/10'
              : 'text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50'
          }`}
          title={alwaysOnTop ? t('pinChat.disableAlwaysOnTop') : t('pinChat.enableAlwaysOnTop')}
        >
          {alwaysOnTop ? <Pin size={16} /> : <PinOff size={16} />}
        </button>
        <button
          onClick={() => activeSessionId && void getHostApi()?.pinChat.unpin(activeSessionId)}
          className="h-9 w-9 flex items-center justify-center rounded-lg text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50 active:bg-bg-active/70 transition-colors"
          title={t('pinChat.unpin')}
        >
          <X size={16} />
        </button>
      </>
    ) : leadingHeaderActions ? (
      <>
        <PanelToggleButton side="left" open={isSidebarOpen} onClick={toggleSidebar} />
        <PanelToggleButton
          side="bottom"
          open={isBottomOpen}
          onClick={toggleBottomPanel}
          title={t('panel.terminal')}
        />
        <BrowserWindowButton />
        {pinnedMode !== 'placeholder' && activeSessionId && (
          <BotBindingChip sessionId={activeSessionId} />
        )}
        {sessionTools}
      </>
    ) : (
      <>
        {/* bot 会话的工作位置胶囊（非 bot 会话自己渲染为空） */}
        {pinnedMode !== 'placeholder' && activeSessionId && (
          <BotBindingChip sessionId={activeSessionId} />
        )}
        {sessionTools}
        {!isWeb && pinnedMode !== 'placeholder' && activeSessionId && (
          <button
            onClick={() => void getHostApi()?.pinChat.pin(activeSessionId)}
            className="h-9 w-9 flex items-center justify-center rounded-lg text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50 active:bg-bg-active/70 transition-colors"
            title={t('pinChat.pin')}
          >
            <PictureInPicture2 size={16} />
          </button>
        )}
        {/* 浏览器是独立窗口：这里开 / 聚焦它；agent 开 tab 不会弹窗，这里的计数告诉用户有页面。
            web 客户端里点它在新标签页开浏览器管理页（#browser-manager：那台电脑上浏览器的标签页与设置） */}
        <BrowserWindowButton />
        <PanelToggleButton side="left" open={isSidebarOpen} onClick={toggleSidebar} />
        {/* 底部栏（终端）：浏览器里也能用（终端输出经网络客户端的推送回来） */}
        <PanelToggleButton
          side="bottom"
          open={isBottomOpen}
          onClick={toggleBottomPanel}
          title={t('panel.terminal')}
        />
      </>
    )

  // 悬浮窗 placeholder：会话已被悬浮，正文替换为「聚焦悬浮窗 / 恢复到此处」占位
  const placeholder =
    pinnedMode === 'placeholder' ? (
      <div className="flex-1 flex items-center justify-center px-6">
        <div className="flex flex-col items-center gap-4 text-center max-w-sm">
          <PictureInPicture2 size={36} className="text-text-tertiary/60" />
          <div className="text-sm text-text-secondary">{t('pinChat.placeholderTitle')}</div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => activeSessionId && void getHostApi()?.pinChat.focus(activeSessionId)}
              className="px-3 py-1.5 text-xs rounded-md bg-accent/15 text-accent hover:bg-accent/25 transition-colors"
            >
              {t('pinChat.focusFloating')}
            </button>
            <button
              onClick={() => activeSessionId && void getHostApi()?.pinChat.unpin(activeSessionId)}
              className="px-3 py-1.5 text-xs rounded-md bg-bg-hover/60 text-text-secondary hover:bg-bg-hover transition-colors"
            >
              {t('pinChat.restoreHere')}
            </button>
          </div>
        </div>
      </div>
    ) : undefined

  const chatBody = (
    <ChatBody
      className="relative flex flex-col flex-1 min-w-0 h-full"
      headerCaps={{
        windowDrag: true,
        sessionConfig: true,
        // macOS 主窗为 hiddenInset：交通灯常驻窗口左上角。侧边栏展开且非浮层抽屉时它落在侧边栏上，
        // 否则顶栏顶到窗口左缘 → 标题会被交通灯压住，故此时改由顶栏留白。悬浮窗无交通灯 → 不留。
        macTrafficLights: isMac && !isFloating && !isSidebarOpen,
        actionsLeading: leadingHeaderActions && !isFloating
      }}
      headerHeightClassName="h-11"
      onOpenSessionConfig={() => setShowSessionConfig(true)}
      rightActions={useDesktopVerticalRail ? undefined : rightActions}
      // 会话面板（共享组件）：媒体/PDF 走本窗口的解析器（桌面 shuvix-preview://，web 客户端 /files/preview），
      // Files 内容注入桌面 caps（系统文件管理器打开目录 / 定位条目；web 客户端里显示路径并给一个复制按钮）
      sessionPanel={
        <MediaUrlProvider value={hostMediaResolver}>
          <SessionPanel
            sessionId={activeSessionId}
            overlay={overlaySessionPanel}
            filesContent={
              <FilesPanel
                onOpenFolder={(p) => void window.api.app.openFolder(p)}
                onRevealPath={(p) => void window.api.app.revealPath(p)}
              />
            }
          />
        </MediaUrlProvider>
      }
      banner={
        // 运行时资源横幅 —— 前段是 agent profile 标记（root agent 出现后才渲染，见
        // AgentProfileChip），后段是 SSH / 数据库连接胶囊；两者皆无时自身返回 null。
        // 标记只在主窗渲染：悬浮窗没有 app 级右面板，点击标记的「开右栏 + 筛选」无的放矢
        // （产品决议 2026-09）；SSH/DB 连接胶囊在悬浮窗照常。
        // 会话工具栏与「免询问」胶囊已不在这里：前者进了顶栏 rightActions，后者删除
        activeSessionId && pinnedMode !== 'placeholder' ? (
          <StatusBanner
            sessionId={activeSessionId}
            leading={
              !pinnedMode && profileChipVisible ? (
                <AgentProfileChip sessionId={activeSessionId} />
              ) : undefined
            }
          />
        ) : undefined
      }
      contentOverride={placeholder}
      welcome={<WelcomeView />}
      renderNotebook={(path, sid) => <NotebookSessionView key={sid} path={path} sessionId={sid} />}
      conversationEmptyState={(sid) => <EmptySessionHint sessionId={sid} />}
      overlays={
        // 会话配置弹窗
        showSessionConfig && activeSessionId ? (
          <SessionConfigDialog
            sessionId={activeSessionId}
            onClose={() => setShowSessionConfig(false)}
          />
        ) : undefined
      }
    />
  )

  const toggleFilesPanel = useCallback((): void => {
    if (!activeSessionId) return
    const store = useSessionPanelStore.getState()
    if (sessionPanelActiveTool) {
      store.close(activeSessionId)
    } else {
      store.show(activeSessionId, 'files')
    }
  }, [activeSessionId, sessionPanelActiveTool])

  const nativeDesktopRailSpec: NativeRailSpec | null = useDesktopVerticalRail
    ? {
        visible: true,
        groups: [
          {
            id: 'desktop-panels',
            zone: 'top',
            items: [
              {
                id: 'desktop-sidebar',
                symbol: 'sidebar.left',
                active: isSidebarOpen,
                accessibilityLabel: t('panel.sidebar')
              },
              {
                id: 'desktop-terminal',
                symbol: 'rectangle.bottomthird.inset.filled',
                active: isBottomOpen,
                accessibilityLabel: t('panel.terminal')
              }
            ]
          },
          ...(activeSessionId
            ? [
                {
                  id: 'desktop-session',
                  zone: 'bottom' as const,
                  items: [
                    ...(pinnedMode !== 'placeholder'
                      ? [
                          {
                            id: 'desktop-files',
                            symbol: 'folder',
                            active: sessionPanelActiveTool !== null,
                            accessibilityLabel: t('mobile.files')
                          }
                        ]
                      : []),
                    {
                      id: 'desktop-config',
                      symbol: 'slider.horizontal.3',
                      accessibilityLabel: t('sessionConfig.title')
                    }
                  ]
                }
              ]
            : [])
        ]
      }
    : null

  useNativeVerticalRail(10, nativeDesktopRailSpec, ({ id }) => {
    if (id === 'desktop-sidebar') toggleSidebar()
    else if (id === 'desktop-terminal') toggleBottomPanel()
    else if (id === 'desktop-files') toggleFilesPanel()
    else if (id === 'desktop-config' && activeSessionId) setShowSessionConfig(true)
  })

  useSuppressNativeVerticalRail(showSessionConfig)

  if (!useDesktopVerticalRail) {
    return chatBody
  }

  return (
    <div
      className={`flex h-full w-full ${
        verticalBarEdge === 'leading' ? 'flex-row-reverse' : 'flex-row'
      }`}
    >
      {chatBody}
      <VerticalRail edge={verticalBarEdge} roleName="desktop">
        <VerticalRailCapsule>
          <VerticalRailAction
            onClick={toggleSidebar}
            active={isSidebarOpen}
            aria-label={t('panel.sidebar')}
            title={t('panel.sidebar')}
            label={t('panel.sidebar')}
          >
            <PanelLeft size={19} aria-hidden="true" />
          </VerticalRailAction>
          <VerticalRailAction
            onClick={toggleBottomPanel}
            active={isBottomOpen}
            aria-label={t('panel.terminal')}
            title={t('panel.terminal')}
            label={t('panel.terminal')}
          >
            <PanelBottom size={19} aria-hidden="true" />
          </VerticalRailAction>
        </VerticalRailCapsule>
        {activeSessionId && (
          <VerticalRailCapsule>
            {pinnedMode !== 'placeholder' && (
              <VerticalRailAction
                onClick={toggleFilesPanel}
                active={sessionPanelActiveTool !== null}
                aria-label={t('mobile.files')}
                title={t('mobile.files')}
                label={t('mobile.files')}
              >
                <FolderOpen size={19} aria-hidden="true" />
              </VerticalRailAction>
            )}
            <VerticalRailAction
              onClick={() => setShowSessionConfig(true)}
              aria-label={t('sessionConfig.title')}
              title={t('sessionConfig.title')}
              label={t('mobile.details')}
            >
              <SlidersHorizontal size={18} aria-hidden="true" />
            </VerticalRailAction>
          </VerticalRailCapsule>
        )}
      </VerticalRail>
    </div>
  )
}
