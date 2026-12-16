/**
 * BottomPanel — 底部面板（终端容器）
 * 位于聊天区 + 右侧面板之下（不含左侧边栏），顶部可拖拽调整高度。
 *
 * 终端以「浏览器式 tab 条」组织：一次只显示激活终端，
 * 占满整个内容区；所有 Terminal 常驻挂载，经 visibility 切换避免 xterm 重建。
 *
 * 专注模式：整块淡化（终端是当前会话之外的旁路面板），悬浮 / 键盘聚焦即恢复——
 * 与输入区同一手感，而非右侧面板那种「只淡化未选中页签」：底部栏与对话共用聊天列，
 * 正文才是抢注意力的那部分，只淡 tab 条等于没覆盖。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Box, ChevronDown, Laptop, Plus, TerminalSquare, X } from 'lucide-react'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { useChatStore } from '@shuvix/chat-ui'
import { startPanelDrag, useFocusDim } from '@shuvix/app-shell'
import { useBottomPanelStore } from '../../stores/bottomPanelStore'
import { resolveCurrentSessionTerminalTarget, useTerminalStore } from '../../stores/terminalStore'
import { useRuntimeEnvStore } from '../../stores/runtimeEnvStore'
import { XTerminal } from './XTerminal'

export function BottomPanel(): React.JSX.Element {
  const { t } = useTranslation()
  const height = useBottomPanelStore((s) => s.height)
  const setHeight = useBottomPanelStore((s) => s.setHeight)
  const close = useBottomPanelStore((s) => s.close)
  const tabs = useTerminalStore((s) => s.tabs)
  const activeTabId = useTerminalStore((s) => s.activeTabId)
  const setActiveTab = useTerminalStore((s) => s.setActiveTab)
  const createTab = useTerminalStore((s) => s.createTab)
  const closeTab = useTerminalStore((s) => s.closeTab)
  const projectPath = useChatStore((s) => s.projectPath)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const sessions = useChatStore((s) => s.sessions)
  const environments = useRuntimeEnvStore((s) => s.environments)
  const statuses = useRuntimeEnvStore((s) => s.statuses)

  const selectableEnvs = environments.filter(
    (e) =>
      e.id === HOST_ENVIRONMENT_ID ||
      !statuses[e.id]?.readiness ||
      statuses[e.id].readiness === 'ready'
  )
  const hasCustomEnv = selectableEnvs.some((e) => e.id !== HOST_ENVIRONMENT_ID)

  const [envMenuOpen, setEnvMenuOpen] = useState(false)
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties | null>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const menuPanelRef = useRef<HTMLDivElement>(null)

  const repositionMenu = useCallback(() => {
    const el = menuTriggerRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const panelW = 200
    const left = Math.min(Math.max(8, r.left), window.innerWidth - panelW - 8)
    setMenuStyle({
      position: 'fixed',
      left,
      bottom: window.innerHeight - r.top + 4,
      width: panelW,
      zIndex: 60
    })
  }, [])

  useEffect(() => {
    if (!envMenuOpen) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (menuTriggerRef.current?.contains(target) || menuPanelRef.current?.contains(target)) return
      setEnvMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setEnvMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', repositionMenu)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', repositionMenu)
    }
  }, [envMenuOpen, repositionMenu])

  const handleNewTab = useCallback(() => {
    createTab(resolveCurrentSessionTerminalTarget())
  }, [createTab])

  const handleNewTabInEnv = useCallback(
    (envId: string, envName?: string) => {
      const activeSession = activeSessionId
        ? sessions.find((s) => s.id === activeSessionId)
        : undefined
      createTab({
        cwd: projectPath?.trim() || activeSession?.settings?.workingDirectory?.trim() || undefined,
        projectId: activeSession ? (projectContextIdOf(activeSession) ?? undefined) : undefined,
        runtimeEnvId: envId,
        runtimeEnvName: envName
      })
      setEnvMenuOpen(false)
    },
    [activeSessionId, createTab, projectPath, sessions]
  )

  const defaultTarget = resolveCurrentSessionTerminalTarget()
  const newTabTooltip =
    defaultTarget.runtimeEnvId &&
    defaultTarget.runtimeEnvId !== HOST_ENVIRONMENT_ID &&
    defaultTarget.runtimeEnvName
      ? t('panel.newTerminalInEnv', { name: defaultTarget.runtimeEnvName })
      : t('panel.newTerminal')

  // 专注模式淡化；拖拽调高时不淡化——拖过 maxHeight 上限后光标会甩出面板（hover 断开），
  // 拖到一半整块闪暗看着像 bug
  const { dim } = useFocusDim()
  const [resizing, setResizing] = useState(false)
  const faded = dim && !resizing

  const startDrag = useCallback(
    (e: React.MouseEvent | React.PointerEvent) => {
      if (e.button !== 0) return
      const startH = useBottomPanelStore.getState().height
      setResizing(true)
      // 往上拖（delta < 0）变高；手势见 startPanelDrag（往上会经过对话里的 iframe）
      startPanelDrag(e, {
        axis: 'y',
        onMove: (delta) => setHeight(startH - delta),
        onEnd: () => setResizing(false)
      })
    },
    [setHeight]
  )

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType === 'mouse') return
      startDrag(e)
    },
    [startDrag]
  )

  return (
    <div
      className={`flex-shrink-0 flex flex-col bg-bg-secondary overflow-hidden transition-opacity duration-200 ${
        faded ? 'opacity-30 hover:opacity-100 focus-within:opacity-100' : ''
      }`}
      style={{ height, maxHeight: '70%' }}
    >
      {/* 顶部拖拽分隔条（与 BrowserResizeHandle 同样式，横向版，支持触摸/手写笔） */}
      <div
        className="flex-shrink-0 h-px bg-border-secondary/50 cursor-row-resize relative group z-10 touch-none"
        onMouseDown={startDrag}
        onPointerDown={onPointerDown}
      >
        {/* 透明加高击中区域（上下各扩展 8px，兼顾鼠标与触屏手指） */}
        <div className="absolute inset-x-0 -top-2 -bottom-2" />
        {/* 可见高亮仅 1px 高 */}
        <div className="absolute inset-x-0 top-0 h-px group-hover:bg-accent/40 group-active:bg-accent/60 transition-colors" />
      </div>

      {/* tab 条（激活 tab 与内容区同底色形成连接感） */}
      <div className="flex-shrink-0 flex items-end gap-0.5 px-1.5 pt-1 border-b border-border-secondary/30 select-none">
        <TerminalSquare size={13} className="flex-shrink-0 text-text-tertiary mx-1 mb-1.5" />
        <div className="flex items-end gap-0.5 min-w-0 overflow-x-auto">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId
            return (
              <div
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                title={tab.runtimeEnvName ? `${tab.title} (${tab.runtimeEnvName})` : tab.title}
                className={`group flex items-center gap-1 min-w-0 max-w-44 px-1.5 py-1 rounded-t-md cursor-default transition-colors ${
                  isActive
                    ? 'bg-bg-primary text-text-primary'
                    : 'text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50'
                }`}
              >
                {tab.runtimeEnvId !== HOST_ENVIRONMENT_ID && (
                  <Box
                    size={10}
                    className="flex-shrink-0 text-text-tertiary"
                    data-terminal-remote-icon=""
                  />
                )}
                <span
                  className={`flex-1 min-w-0 truncate text-[10px] leading-none ${tab.exited ? 'opacity-50 line-through' : ''}`}
                >
                  {tab.title}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    closeTab(tab.id)
                  }}
                  title={t('panel.closeTerminal')}
                  className={`flex-shrink-0 p-px rounded hover:bg-bg-hover text-text-tertiary hover:text-text-secondary ${
                    isActive ? '' : 'opacity-0 group-hover:opacity-100'
                  }`}
                >
                  <X size={10} />
                </button>
              </div>
            )
          })}
        </div>
        <button
          onClick={handleNewTab}
          title={newTabTooltip}
          data-terminal-new-btn=""
          className="flex-shrink-0 p-1 mb-0.5 rounded-md text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50 transition-colors"
        >
          <Plus size={11} />
        </button>
        {hasCustomEnv && (
          <button
            ref={menuTriggerRef}
            onClick={() => {
              if (!envMenuOpen) repositionMenu()
              setEnvMenuOpen((v) => !v)
            }}
            title={t('panel.chooseTerminalEnv')}
            data-terminal-env-menu-btn=""
            className="flex-shrink-0 px-0.5 py-1 mb-0.5 -ml-0.5 rounded-md text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50 transition-colors"
          >
            <ChevronDown size={10} />
          </button>
        )}
        {envMenuOpen &&
          menuStyle &&
          createPortal(
            <div
              ref={menuPanelRef}
              style={menuStyle}
              data-terminal-env-menu=""
              className="picker-panel rounded-xl p-1 flex flex-col gap-0.5 shadow-lg"
            >
              {selectableEnvs.map((env) => {
                const isHost = env.id === HOST_ENVIRONMENT_ID
                const envLabel = isHost ? t('runtimeEnv.hostShortName') : env.name
                return (
                  <button
                    key={env.id}
                    type="button"
                    data-terminal-env-option={env.id}
                    onClick={() => handleNewTabInEnv(env.id, isHost ? undefined : env.name)}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-xs text-text-primary hover:bg-bg-hover/70 transition-colors"
                  >
                    {isHost ? (
                      <Laptop size={12} className="flex-shrink-0 text-text-tertiary" />
                    ) : (
                      <Box size={12} className="flex-shrink-0 text-text-tertiary" />
                    )}
                    <span className="flex-1 truncate">{envLabel}</span>
                  </button>
                )
              })}
            </div>,
            document.body
          )}
        <div className="flex-1" />
        <button
          onClick={close}
          title={t('common.close')}
          className="flex-shrink-0 p-1 mb-0.5 rounded-md text-text-tertiary hover:text-text-secondary hover:bg-bg-hover/50 transition-colors"
        >
          <X size={13} />
        </button>
      </div>

      {/* 内容区 — 所有终端常驻挂载，仅激活者可见并占满全高 */}
      <div className="flex-1 min-h-0 relative bg-bg-primary">
        {tabs.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <button
              onClick={handleNewTab}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-text-tertiary hover:text-text-secondary bg-bg-secondary hover:bg-bg-hover/40 rounded-md transition-colors"
            >
              <Plus size={12} />
              <span>{t('panel.newTerminal')}</span>
            </button>
          </div>
        ) : (
          tabs.map((tab) => {
            const isActive = tab.id === activeTabId
            return (
              <div
                key={tab.id}
                className="absolute inset-0 p-1.5"
                style={isActive ? undefined : { visibility: 'hidden', pointerEvents: 'none' }}
              >
                <XTerminal tab={tab} visible={isActive} />
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
