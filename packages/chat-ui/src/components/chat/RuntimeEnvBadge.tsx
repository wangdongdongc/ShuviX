import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Box, Check, ChevronDown, Laptop, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { useChatHost } from '@shuvix/chat-ui'
import { useChatDensity } from '../../host/chatHostContext'
import { useChatStore } from '../../stores/chatStore'

export interface RuntimeEnvBadgeProps {
  /** 只读模式（如会话运行中）：仅展示当前环境，不可点击切换 */
  readonly?: boolean
  /** 矮宽横屏单行胶囊模式：仅显示图标，点击仍可弹出切换菜单 */
  iconOnly?: boolean
  /** 移动端单行胶囊上方的轻浮状态条样式：透明无底色（环境失效时仍保留警告底色） */
  subtle?: boolean
}

/**
 * 输入栏运行环境胶囊 / 选择器（紧跟在 ModelPicker 右侧）：
 * - 仅在「存在至少 1 个自定义环境」或「当前会话已绑定非本机环境」时展示；
 * - `readonly`、笔记本会话或宿主未注入切换回调时渲染为静态只读胶囊；
 * - 欢迎页（无 activeSessionId）与已有空闲会话在宿主提供 `onSwitchRuntimeEnv` 时均可点击弹出毛玻璃浮层选择/切换运行环境；
 * - 若绑定的环境已失效，胶囊呈警告色提示，点击即可直接切换。
 */
export function RuntimeEnvBadge({
  readonly = false,
  iconOnly = false,
  subtle = false
}: RuntimeEnvBadgeProps = {}): React.JSX.Element | null {
  const { t } = useTranslation()
  const runtimeEnv = useChatHost().runtimeEnv
  const density = useChatDensity()
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const sessions = useChatStore((s) => s.sessions)
  const welcomeRuntimeEnvId = useChatStore((s) => s.welcomeRuntimeEnvId)
  const setWelcomeRuntimeEnvId = useChatStore((s) => s.setWelcomeRuntimeEnvId)

  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties | null>(null)

  const reposition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const gap = 6
    const panelW = 240
    const estH = 220
    const left = Math.min(Math.max(8, r.left), window.innerWidth - panelW - 8)
    const openUp = window.innerHeight - r.bottom < estH && r.top > window.innerHeight - r.bottom
    setPanelStyle({
      position: 'fixed',
      left,
      width: panelW,
      zIndex: 50,
      ...(openUp ? { bottom: window.innerHeight - r.top + gap } : { top: r.bottom + gap })
    })
  }, [])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', reposition)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', reposition)
    }
  }, [open, reposition])

  if (!runtimeEnv) return null

  const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined
  const hasHostEnv = runtimeEnv.environments.some((e) => e.id === HOST_ENVIRONMENT_ID)
  const fallbackEnvId =
    runtimeEnv.defaultEnvironmentId ||
    (hasHostEnv ? HOST_ENVIRONMENT_ID : runtimeEnv.environments[0]?.id || HOST_ENVIRONMENT_ID)
  const boundEnvId = activeSession
    ? activeSession.settings?.runtimeEnvId || (hasHostEnv ? HOST_ENVIRONMENT_ID : fallbackEnvId)
    : welcomeRuntimeEnvId || fallbackEnvId

  const hasCustomEnv = runtimeEnv.environments.some((e) => e.id !== HOST_ENVIRONMENT_ID)
  const isNonHost = boundEnvId !== HOST_ENVIRONMENT_ID
  if (!(hasCustomEnv || isNonHost)) return null

  const env = runtimeEnv.environments.find((e) => e.id === boundEnvId)
  const isHost = env
    ? env.kind === 'host'
    : boundEnvId === HOST_ENVIRONMENT_ID && (hasHostEnv || runtimeEnv.environments.length === 0)
  const isMissing = !isHost && !env
  const label = isHost
    ? t('runtimeEnv.hostShortName')
    : (env?.name ?? t('runtimeEnv.missingEnvLabel'))
  const fullName = isHost
    ? t('runtimeEnv.hostName')
    : (env?.name ?? t('runtimeEnv.missingEnvLabel'))
  const touch = density === 'touch'

  const selectableEnvs = runtimeEnv.environments.filter(
    (e) => e.id === HOST_ENVIRONMENT_ID || e.ready !== false
  )
  const canSwitch =
    !readonly &&
    !activeSession?.settings?.notebookPath &&
    !!runtimeEnv.onSwitchRuntimeEnv &&
    (selectableEnvs.length > 1 || (isMissing && selectableEnvs.length > 0))

  if (!canSwitch) {
    return (
      <span
        data-runtime-env-badge=""
        data-runtime-env-id={boundEnvId}
        data-runtime-env-missing={isMissing ? '' : undefined}
        title={t('runtimeEnv.badgeTooltip', { name: fullName })}
        className={`min-w-0 inline-flex items-center justify-center rounded-full cursor-default select-none ${
          isMissing
            ? 'bg-warning/15 text-warning'
            : subtle
              ? 'bg-transparent text-text-secondary/90'
              : 'bg-bg-tertiary/35 text-text-secondary'
        } ${
          iconOnly
            ? 'h-8 w-8 flex-shrink-0'
            : subtle
              ? `gap-1 h-7 ${isMissing ? 'px-2' : 'px-1.5'} text-[12px]`
              : `gap-1.5 ${touch ? 'h-9 px-3 text-[13px]' : 'h-8 px-2.5 text-[12.5px]'}`
        }`}
      >
        {isHost ? (
          <Laptop
            size={iconOnly ? 14 : subtle ? 12 : 13}
            className="flex-shrink-0 text-text-tertiary"
          />
        ) : (
          <Box
            size={iconOnly ? 14 : subtle ? 12 : 13}
            className={`flex-shrink-0 ${isMissing ? 'text-warning' : 'text-text-tertiary'}`}
          />
        )}
        {!iconOnly && (
          <span
            className={
              touch
                ? 'min-w-0 max-w-[76px] sm:max-w-[120px] truncate'
                : 'min-w-0 max-w-[120px] truncate'
            }
          >
            {label}
          </span>
        )}
      </span>
    )
  }

  const toggle = (): void => {
    if (switching) return
    if (!open) reposition()
    setOpen((v) => !v)
  }

  const handleSelect = async (targetEnvId: string): Promise<void> => {
    setOpen(false)
    if (targetEnvId === boundEnvId) return
    if (!activeSessionId) {
      setWelcomeRuntimeEnvId(targetEnvId)
      return
    }
    if (!runtimeEnv.onSwitchRuntimeEnv) return
    setSwitching(true)
    try {
      await runtimeEnv.onSwitchRuntimeEnv(activeSessionId, targetEnvId)
    } finally {
      setSwitching(false)
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        disabled={switching}
        data-runtime-env-badge=""
        data-runtime-env-id={boundEnvId}
        data-runtime-env-missing={isMissing ? '' : undefined}
        title={t('runtimeEnv.badgeTooltip', { name: fullName })}
        aria-label={t('runtimeEnv.badgeTooltip', { name: fullName })}
        className={`min-w-0 inline-flex items-center justify-center rounded-full transition-colors cursor-pointer disabled:opacity-60 ${
          isMissing
            ? 'bg-warning/15 hover:bg-warning/25 text-warning'
            : subtle
              ? 'bg-transparent active:bg-bg-hover/60 text-text-secondary/90 hover:text-text-primary'
              : 'bg-bg-tertiary/40 hover:bg-bg-tertiary/75 active:bg-bg-hover/70 text-text-secondary hover:text-text-primary'
        } ${
          iconOnly
            ? 'h-8 w-8 flex-shrink-0'
            : subtle
              ? `gap-1 h-7 ${isMissing ? 'px-2' : 'px-1.5'} text-[12px]`
              : `gap-1.5 ${touch ? 'h-9 px-3 text-[13px]' : 'h-8 px-2.5 text-[12.5px]'}`
        }`}
      >
        {switching ? (
          <Loader2
            size={iconOnly ? 14 : subtle ? 12 : 13}
            className="flex-shrink-0 animate-spin text-text-tertiary"
          />
        ) : isHost ? (
          <Laptop
            size={iconOnly ? 14 : subtle ? 12 : 13}
            className="flex-shrink-0 text-text-tertiary"
          />
        ) : (
          <Box
            size={iconOnly ? 14 : subtle ? 12 : 13}
            className={`flex-shrink-0 ${isMissing ? 'text-warning' : 'text-text-tertiary'}`}
          />
        )}
        {!iconOnly && (
          <>
            <span
              className={
                touch
                  ? 'min-w-0 max-w-[76px] sm:max-w-[120px] truncate'
                  : 'min-w-0 max-w-[120px] truncate'
              }
            >
              {label}
            </span>
            <ChevronDown size={subtle ? 12 : 13} className="flex-shrink-0 opacity-70" />
          </>
        )}
      </button>

      {open &&
        panelStyle &&
        createPortal(
          <div
            ref={panelRef}
            data-runtime-env-picker-panel=""
            style={panelStyle}
            className="picker-panel rounded-2xl border border-border-secondary/25 bg-bg-primary/70 shadow-[0_12px_36px_-10px_rgba(0,0,0,0.12)] backdrop-blur-2xl backdrop-saturate-150 py-1.5 overflow-hidden"
          >
            <div className="px-2.5 py-1 text-[10.5px] font-medium text-text-tertiary">
              {t('runtimeEnv.switchEnv')}
            </div>
            <div className="px-1 space-y-0.5 max-h-[220px] overflow-y-auto">
              {selectableEnvs.map((item) => {
                const itemIsHost = item.kind === 'host'
                const selected = item.id === boundEnvId
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-runtime-env-option={item.id}
                    onClick={() => void handleSelect(item.id)}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-[12px] text-left transition-colors ${
                      selected
                        ? 'bg-accent/10 text-text-primary font-medium'
                        : 'text-text-secondary hover:bg-bg-hover/60 hover:text-text-primary'
                    }`}
                  >
                    {itemIsHost ? (
                      <Laptop size={13} className="flex-shrink-0 text-text-tertiary" />
                    ) : (
                      <Box size={13} className="flex-shrink-0 text-text-tertiary" />
                    )}
                    <span className="flex-1 min-w-0 truncate">
                      {itemIsHost ? t('runtimeEnv.hostName') : item.name}
                    </span>
                    {selected && <Check size={13} className="flex-shrink-0 text-accent" />}
                  </button>
                )
              })}
            </div>
            {activeSessionId && (
              <div className="px-2.5 pt-1.5 pb-0.5 text-[10.5px] leading-snug text-text-tertiary border-t border-border-secondary/30 mt-1">
                {t('runtimeEnv.switchEnvHint')}
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  )
}
