import type { ReactNode } from 'react'
import { getHostApi, useChatStore } from '@shuvix/chat-ui'
import { X, icons } from 'lucide-react'
import { useFocusDim } from '../sidebar/useFocusDim'

export interface StatusBannerProps {
  sessionId: string
  /**
   * 前插槽：渲染在连接胶囊之前的宿主内容（桌面端为 agent profile 标记 AgentProfileChip）。
   * 宿主不传时（扩展）行为与原先一致。注意传入的元素自身可能渲染为 null —— 是否传
   * leading 由宿主按可见性判断，本组件只认「传没传」。
   */
  leading?: ReactNode
}

/**
 * 运行时资源横幅（桌面/扩展共用）—— 紧贴顶栏下方，作为 ChatBody 的 banner 插槽。
 *
 * 内容两段：宿主经 `leading` 插槽注入的前置标记（桌面端是 agent profile 胶囊），外加本会话
 * 持有的运行时连接（桌面为 SSH / 数据库，见 DefaultChatGateway.getRuntimeStatuses），每项
 * 可点 X 断开。无 leading 且无连接时整条横幅返回 null —— 于是绝大多数会话根本不会看到
 * 这条 bar。
 *
 * 曾经并列在这里的两项都已搬走：
 *   - 「免询问」提示胶囊删掉了（开关本身也已于 2026-10-01 删除）；
 *   - 会话工具栏（SessionToolbar）进了顶栏右侧按钮簇 —— 它当初从正文右上角的浮层挪来
 *     这条 bar，是为了不压住右对齐的用户气泡；顶栏同样不压正文，还不必为它留一整行。
 * 也因此不再需要定高（min-h）：横幅里只剩等高的胶囊，不会随开合忽高忽低。
 *
 * 专注模式淡化与顶栏 / 侧栏 / 面板页签同一套判定与手感（悬浮即恢复不透明）：整条一起淡，
 * 底色与描边也在内 —— 它是对话上方的一条陈设，不是对话本身。
 */
export function StatusBanner({ sessionId, leading }: StatusBannerProps): React.JSX.Element | null {
  const runtimes = useChatStore((s) => s.sessionResources[sessionId]?.runtimes)
  // hook 必须在下面的早退之前调用
  const { dim } = useFocusDim()

  const runtimeEntries = runtimes ? Object.entries(runtimes) : []
  if (!leading && runtimeEntries.length === 0) return null

  return (
    <div
      className={`flex-shrink-0 flex items-center gap-2 pl-[calc(1rem+var(--shuvix-safe-left,env(safe-area-inset-left,0px)))] pr-[calc(1rem+var(--shuvix-safe-right,env(safe-area-inset-right,0px)))] py-1 bg-bg-secondary/60 border-b border-border-secondary/30 transition-opacity duration-200 ${
        dim ? 'opacity-30 hover:opacity-100' : ''
      }`}
    >
      {leading}
      {runtimeEntries.map(([runtimeId, info]) => {
        const IconComponent = info.icon ? icons[info.icon as keyof typeof icons] : null
        return (
          <span
            key={runtimeId}
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs"
            style={
              info.color
                ? {
                    color: info.color,
                    backgroundColor: `color-mix(in srgb, ${info.color} 10%, transparent)`
                  }
                : {
                    color: 'var(--color-accent)',
                    backgroundColor: 'color-mix(in srgb, var(--color-accent) 10%, transparent)'
                  }
            }
          >
            {IconComponent && <IconComponent size={12} />}
            <span className="truncate max-w-[160px]">{info.label}</span>
            {info.description && <span className="opacity-60">({info.description})</span>}
            <button
              onClick={() => getHostApi()?.runtime.destroy({ sessionId, runtimeId })}
              className="ml-0.5 rounded hover:bg-current/20 transition-colors p-0.5"
            >
              <X size={10} />
            </button>
          </span>
        )
      })}
    </div>
  )
}
