import { useTranslation } from 'react-i18next'
import { useChatStore, RedactedText } from '@shuvix/chat-ui'
import { useFocusDim } from '../sidebar/useFocusDim'

/**
 * ChatHeader —— 聊天主视图顶栏（桌面/WebUI/扩展共用）。
 *
 * 共享：容器外壳（含可选窗口拖拽区）+ 会话标题（开启 sessionConfig 时标题本身即会话设置按钮）。
 * 差异通过 caps 能力开关与 rightActions 插槽表达：
 *   - 桌面把 pin/悬浮/浏览器/侧栏开关等窗口相关簇作为 rightActions 传入；
 *   - 扩展只注入「折叠会话列表」一个按钮。
 * 会话设置弹窗由宿主自渲染（桌面 SessionConfigDialog，扩展自有），本组件只发 onOpenSessionConfig。
 * 会话工具栏（Files/Preview/Sub-agent 入口）由宿主放进 rightActions 的最左段，
 * 与窗口控制簇之间隔一道竖线；顶栏整体的专注淡化因此也罩住它。
 */
export interface ChatHeaderCaps {
  /** Electron 无边框窗口拖拽区（加 titlebar-drag / titlebar-no-drag 类）。扩展/web 置 false */
  windowDrag?: boolean
  /** 点击会话标题打开会话设置 */
  sessionConfig?: boolean
  /** macOS 交通灯左侧留白 —— 无边框窗口里顶栏顶到窗口左缘时开启，避免标题被交通灯压住 */
  macTrafficLights?: boolean
}

export interface ChatHeaderProps {
  caps?: ChatHeaderCaps
  /** 点击会话标题打开会话设置（宿主据此打开自己的弹窗） */
  onOpenSessionConfig?: () => void
  /** 右侧按钮簇（宿主专属：pin/浏览器/侧栏开关 …） */
  rightActions?: React.ReactNode
  /** 顶栏整体高度类（默认 h-11，44px 统一舒适热区） */
  heightClassName?: string
}

export function ChatHeader({
  caps = {},
  onOpenSessionConfig,
  rightActions,
  heightClassName = 'h-11'
}: ChatHeaderProps): React.JSX.Element {
  const { t } = useTranslation()
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const sessions = useChatStore((s) => s.sessions)
  const sessionTitle = sessions.find((s) => s.id === activeSessionId)?.title || null
  const { dim } = useFocusDim()

  const drag = caps.windowDrag ? 'titlebar-drag' : ''
  const noDrag = caps.windowDrag ? 'titlebar-no-drag' : ''
  // 交通灯组自窗口左缘 16px 起、宽 52px（三个 12px 按钮 + 两处 8px 间隔）→ 右缘 68px，再留 10px 余量。
  // 与侧边栏的展开/收起同步过渡（duration-200），标题随之平移而非瞬跳
  const leftPad = caps.macTrafficLights ? 'pl-[78px]' : 'pl-2'

  return (
    <div
      className={`${drag} flex-shrink-0 flex items-center ${leftPad} pr-2 transition-[opacity,padding] duration-200 ${heightClassName} ${dim ? 'opacity-30 hover:opacity-100' : ''}`}
    >
      {/* 左侧：会话标题（开启 sessionConfig 时点击打开会话设置；容器不加 no-drag，剩余空间可拖动窗口） */}
      <div className="flex items-center gap-0.5 min-w-0 flex-1">
        {sessionTitle &&
          (caps.sessionConfig ? (
            <button
              type="button"
              data-session-config-trigger=""
              onClick={onOpenSessionConfig}
              className={`${noDrag} text-[14px] font-medium text-text-secondary hover:text-text-primary transition-colors px-2.5 py-1.5 rounded-lg hover:bg-bg-hover/50 active:bg-bg-active/70 truncate min-w-0`}
              title={t('sessionConfig.title')}
            >
              <RedactedText text={sessionTitle} />
            </button>
          ) : (
            <span className="text-[14px] font-medium text-text-secondary px-2.5 py-1.5 truncate min-w-0">
              <RedactedText text={sessionTitle} />
            </span>
          ))}
      </div>

      {/* 右侧：宿主专属按钮簇。self-stretch：容器撑满顶栏高度（按钮照旧垂直居中），
          会话工具栏据此把当前标签的下划线画到顶栏底边、压在会话面板的上边线上 */}
      {rightActions && (
        <div className={`${noDrag} flex items-center self-stretch gap-0.5 flex-shrink-0`}>
          {rightActions}
        </div>
      )}
    </div>
  )
}
