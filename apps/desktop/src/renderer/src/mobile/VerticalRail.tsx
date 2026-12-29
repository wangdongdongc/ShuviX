import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { useNativeVerticalRailEnabled } from './nativeRailBridge'

export type ActiveVerticalBarEdge = 'leading' | 'trailing'

export interface VerticalRailProps {
  edge: ActiveVerticalBarEdge
  children: ReactNode
  className?: string
  /** 隐藏但保持挂载（如 MobileShell 顶层 Tab 与子页切换） */
  hidden?: boolean
  /** 语义标注（tabbar / chat / scope / desktop） */
  roleName?: string
}

/**
 * iPhone Duo 竖向控制轨容器：落在系统预留的 `leading` / `trailing` 安全区列内
 * （位于摄像头与时钟/信号环正下方），让主内容区 100% 留给正文。
 */
export function VerticalRail({
  edge,
  children,
  className = '',
  hidden = false,
  roleName
}: VerticalRailProps): React.JSX.Element {
  const nativeEnabled = useNativeVerticalRailEnabled()
  const widthClass =
    edge === 'trailing'
      ? 'w-[max(72px,var(--shuvix-safe-right,env(safe-area-inset-right,0px)))]'
      : 'w-[max(72px,var(--shuvix-safe-left,env(safe-area-inset-left,0px)))]'

  return (
    <aside
      data-mobile-rail={edge}
      data-rail-role={roleName}
      data-native-rail={nativeEnabled ? 'true' : undefined}
      className={`flex-shrink-0 flex flex-col items-center gap-3 ${widthClass} px-2 pt-[var(--shuvix-vertical-bar-top,172px)] pb-[calc(0.75rem+var(--shuvix-safe-bottom,env(safe-area-inset-bottom,0px)))] bg-bg-primary ${className}`}
      style={hidden ? { display: 'none' } : undefined}
    >
      {nativeEnabled ? (
        <div
          aria-hidden="true"
          className="flex flex-col items-center gap-3"
          style={{ visibility: 'hidden', pointerEvents: 'none' }}
        >
          {children}
        </div>
      ) : (
        children
      )}
    </aside>
  )
}

export interface VerticalRailCircleButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className'
> {
  active?: boolean
  badge?: number
  className?: string
}

/** 竖向控制轨顶部的圆形 Liquid Glass 主按钮（与下方胶囊完全同源：48px 玻璃外环 + 4px 内距 + 40px 圆形按钮） */
export function VerticalRailCircleButton({
  active = false,
  badge,
  className = '',
  children,
  ...rest
}: VerticalRailCircleButtonProps): React.JSX.Element {
  return (
    <div
      className={`liquid-glass-surface relative flex h-12 w-12 items-center justify-center rounded-full p-1 ${className}`}
    >
      <button
        type="button"
        {...rest}
        className={`flex h-10 w-10 items-center justify-center rounded-full transition-all duration-150 active:scale-95 disabled:opacity-40 ${
          active
            ? 'bg-accent/15 text-accent shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_22%,transparent)]'
            : 'text-accent hover:bg-bg-hover/40 active:bg-bg-hover/60'
        }`}
      >
        {children}
      </button>
      {typeof badge === 'number' && badge > 0 && (
        <span
          data-rail-badge=""
          className="pointer-events-none absolute -top-1 -right-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-white shadow-sm"
        >
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </div>
  )
}

/** 竖向控制轨里的圆形胶囊 Liquid Glass 容器（与上方 48px 圆钮等宽对齐） */
export function VerticalRailCapsule({
  children,
  className = ''
}: {
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <div
      className={`liquid-glass-surface flex w-12 flex-col items-center gap-1 rounded-full p-1 ${className}`}
    >
      {children}
    </div>
  )
}

export interface VerticalRailActionProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className'
> {
  active?: boolean
  badge?: number
  /** 仅作无障碍 aria-label / tooltip，不在图标下方渲染文字 */
  label?: string
  className?: string
}

/** 胶囊内的单个纯图标圆形操作项（无文字标签） */
export function VerticalRailAction({
  active = false,
  badge,
  label,
  className = '',
  children,
  'aria-label': ariaLabel,
  title,
  ...rest
}: VerticalRailActionProps): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={ariaLabel ?? label}
      title={title ?? label}
      {...rest}
      className={`relative flex h-10 w-10 items-center justify-center rounded-full transition-all duration-150 active:scale-95 disabled:opacity-40 ${
        active
          ? 'bg-accent/15 text-accent shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_22%,transparent)]'
          : 'text-text-secondary hover:text-text-primary active:bg-bg-hover/60'
      } ${className}`}
    >
      {children}
      {typeof badge === 'number' && badge > 0 && (
        <span
          data-rail-badge=""
          className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-white shadow-sm"
        >
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </button>
  )
}
