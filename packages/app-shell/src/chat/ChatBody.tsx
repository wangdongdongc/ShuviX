import type { ReactNode } from 'react'
import { Conversation, useChatStore } from '@shuvix/chat-ui'
import { ChatHeader, type ChatHeaderCaps } from './ChatHeader'

/**
 * ChatBody —— 聊天主视图正文外壳（桌面/WebUI/扩展共用）。
 *
 * 组合 ChatHeader + 横幅插槽 + 「欢迎 / 笔记本 / 对话」三态切换 + 浮层插槽，
 * 由 store 单一来源派生 activeSessionId / notebookPath（杜绝各宿主各自派生导致的漂移）。
 * notebookPath 为相对路径，交宿主 renderNotebook 注入媒体解析/caps 后渲染；
 * 后端按 sessionId 解析工作目录，故切换项目时不依赖全局 projectPath（避免路径解析竞态）。
 *
 * 宿主差异全部走 props / 插槽：
 *   - headerCaps / rightActions / onOpenSessionConfig —— 顶栏能力与右侧按钮簇
 *   - banner —— 正文列顶部的横幅（桌面传 StatusBanner 列运行时连接；无内容不渲染），
 *     只压在对话之上，不横穿会话面板那一列
 *   - sessionPanel —— 会话面板（正文区右侧平铺的一列，紧贴顶栏之下；有活跃会话且未被 contentOverride 替换时渲染）
 *   - overlays —— 正文之后的浮层（桌面 SessionConfigDialog 等）
 *   - contentOverride —— 整体替换正文（桌面悬浮窗 placeholder 占位）
 *   - welcome —— 无活跃会话时的欢迎视图
 *   - renderNotebook —— 笔记本会话正文（宿主注入媒体解析器/caps）
 *   - conversationEmptyState —— 普通会话空态（可选）
 */
export interface ChatBodyProps {
  /** 顶栏能力开关（窗口拖拽 / 标题点击打开会话设置 / macOS 交通灯留白） */
  headerCaps?: ChatHeaderCaps
  /** 顶栏高度类（桌面 macOS 为交通灯留高传 h-10；默认 h-8） */
  headerHeightClassName?: string
  /** 点击会话标题打开会话设置（宿主据此打开自己的弹窗） */
  onOpenSessionConfig?: () => void
  /** 顶栏右侧按钮簇（宿主专属：pin/悬浮/浏览器/侧栏开关 …） */
  rightActions?: ReactNode
  /** 正文列顶部的横幅插槽（在对话之上、会话面板之外；为空不渲染） */
  banner?: ReactNode
  /** 会话面板 —— 正文区右侧平铺的一列（紧贴顶栏之下，与对话并排、对话收缩让位），
   *  如桌面会话 Files 面板。仅在有活跃会话且正文未被 contentOverride 替换时渲染；
   *  开关/宽度状态由宿主拥有。（会话工具栏不在这里 —— 它由宿主放进顶栏的 rightActions） */
  sessionPanel?: ReactNode
  /** 正文之后的浮层插槽（宿主弹窗，如会话配置对话框） */
  overlays?: ReactNode
  /** 正文整体替换（如桌面悬浮窗 placeholder）；非空时不渲染欢迎/笔记本/对话 */
  contentOverride?: ReactNode
  /** 无活跃会话时的欢迎视图 */
  welcome: ReactNode
  /** 笔记本会话正文渲染（宿主注入媒体解析/caps）；入参为相对 notebookPath + sessionId */
  renderNotebook: (notebookPath: string, sessionId: string) => ReactNode
  /** 普通会话空态（如桌面 EmptySessionHint）；缺省用 Conversation 内置提示 */
  conversationEmptyState?: (sessionId: string) => ReactNode
  /** 根容器类（宿主按布局上下文传：桌面 h-full；扩展 flex-1 min-w-0 …） */
  className?: string
  /**
   * 整个顶栏换成宿主自己的（web 客户端的手机布局：返回键 + 标题 + 文件 / 任务）。缺省 = 共享 ChatHeader，
   * 此时 headerCaps / headerHeightClassName / onOpenSessionConfig / rightActions 才生效
   */
  header?: ReactNode
}

export function ChatBody({
  headerCaps,
  headerHeightClassName,
  onOpenSessionConfig,
  rightActions,
  banner,
  sessionPanel,
  overlays,
  contentOverride,
  welcome,
  renderNotebook,
  conversationEmptyState,
  className = 'relative flex flex-col h-full',
  header
}: ChatBodyProps): React.JSX.Element {
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const sessions = useChatStore((s) => s.sessions)
  // 笔记本会话：绑定 md 的相对路径（非空即渲染 live-preview 而非对话）
  const notebookPath = sessions.find((s) => s.id === activeSessionId)?.settings.notebookPath ?? null

  const content =
    contentOverride ??
    (!activeSessionId ? (
      welcome
    ) : notebookPath ? (
      renderNotebook(notebookPath, activeSessionId)
    ) : (
      <Conversation
        sessionId={activeSessionId}
        emptyState={conversationEmptyState?.(activeSessionId)}
      />
    ))

  // 会话侧栏只在「有活跃会话且正文未被替换」时出现（欢迎页 / 悬浮占位不渲染）
  const sessionUiVisible = !!activeSessionId && !contentOverride

  return (
    <div className={className}>
      {header ?? (
        <ChatHeader
          caps={headerCaps}
          heightClassName={headerHeightClassName}
          onOpenSessionConfig={onOpenSessionConfig}
          rightActions={rightActions}
        />
      )}
      {/* 正文行：左为正文列，右为可选会话面板列 —— 只有顶栏整宽横贯。
          横幅在**正文列之内**（不是顶栏与正文行之间的整宽一条）：它是对话的状态，
          不该在会话面板与顶栏之间横插一杠，把面板从顶栏里它那枚标签的下方推开。
          relative 给中屏浮层态的会话面板（SessionPanel overlay）锚定在顶栏之下、盖住正文列。 */}
      <div className="relative flex flex-1 min-h-0">
        <div className="flex flex-col flex-1 min-w-0">
          {banner}
          {content}
        </div>
        {sessionUiVisible ? sessionPanel : null}
      </div>
      {overlays}
    </div>
  )
}
