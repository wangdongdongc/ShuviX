import { useCallback } from 'react'
import { startPanelDrag } from '../common/panelDrag'

/**
 * SidebarResizeHandle —— 侧栏右侧拖拽分隔条（桌面/扩展共用）。
 *
 * 纯 prop 驱动：宽度与持久化由宿主拥有（桌面 sidebarStore，扩展 chrome.storage），
 * 本组件只负责拖拽手势与命中区域。拖拽方向为正向（向右变宽）。手势见 startPanelDrag（iframe 吞不走事件）。
 */
export interface SidebarResizeHandleProps {
  /** 当前宽度（px），作为拖拽起点 */
  width: number
  /** 最小宽度（px） */
  min: number
  /** 最大宽度（px） */
  max: number
  /** 拖拽中持续回调（已 clamp 到 [min,max]） */
  onResize: (width: number) => void
  /** 拖拽开始（宿主可据此暂停过渡动画 / 屏蔽 iframe 命中） */
  onResizeStart?: () => void
  /** 拖拽结束 */
  onResizeEnd?: () => void
  /** 反向：手柄在面板左侧（如右侧面板），向左拖变宽。默认 false（手柄在右侧，向右变宽）。 */
  invert?: boolean
}

export function SidebarResizeHandle({
  width,
  min,
  max,
  onResize,
  onResizeStart,
  onResizeEnd,
  invert = false
}: SidebarResizeHandleProps): React.JSX.Element {
  const startDrag = useCallback(
    (e: React.MouseEvent | React.PointerEvent) => {
      if (e.button !== 0) return
      const startW = width
      onResizeStart?.()
      startPanelDrag(e, {
        axis: 'x',
        // invert：手柄在面板左侧，向左拖(delta<0)应变宽 → 取反
        onMove: (delta) =>
          onResize(Math.max(min, Math.min(max, startW + (invert ? -delta : delta)))),
        onEnd: onResizeEnd
      })
    },
    [width, min, max, onResize, onResizeStart, onResizeEnd, invert]
  )

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // 鼠标继续走 onMouseDown（避免双触发，且保持桌面/测试零变化）；触控与 Apple Pencil 走指针拖拽
      if (e.pointerType === 'mouse') return
      startDrag(e)
    },
    [startDrag]
  )

  return (
    <div
      data-sidebar-divider=""
      className="flex-shrink-0 w-px bg-border-secondary/50 cursor-col-resize relative group z-10 touch-none"
      onMouseDown={startDrag}
      onPointerDown={onPointerDown}
    >
      {/* 透明宽击中区域（左右各扩展 8px，兼顾鼠标与触屏手指） */}
      <div className="absolute inset-y-0 -left-2 -right-2" />
      {/* 可见高亮仅 1px 宽 */}
      <div
        data-sidebar-divider-indicator=""
        className="absolute inset-y-0 left-0 w-px group-hover:bg-accent/40 group-active:bg-accent/60 transition-colors"
      />
    </div>
  )
}
