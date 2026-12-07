/**
 * SessionItem —— 共享会话列表单行（prop 驱动），从桌面 Sidebar.renderSessionItem 抽出。
 *
 * 通用部分（图标/标题/在跑状态/待输入计数/选中态）两宿主共用；行首图标与收件箱共用 SessionIcon；桌面专属能力（悬浮 pin）
 * 通过可选 prop 注入，缺省即隐藏。
 *
 * 行内**没有任何动作按钮**：配置/导出/删除这些动作统一收在行尾那颗 ⋮ 里（`onMenu`，与右键
 * 同一份菜单，见 RowMenuButton）。菜单由容器组装 —— 一行能做什么取决于宿主注入了哪些回调，
 * 那份判断本来就在容器手里（ProjectSessionGroups）。
 *
 * 子会话（`isSub` / `subCount`）借的是**知识库那套文件夹/文件语汇**：缩进是 .sb-row 的一级
 * （`sb-depth-1`，同知识库子目录；不是每行一条竖线），折叠钮就是行首那枚
 * 图标（同 KnowledgeGroup 的 FolderClosed/FolderOpen 整行可点），数量是标题后一个暗淡的
 * 小数字而不是一枚药丸。有子会话的行，行首图标外面包一层折叠钮：
 * 普通会话的图标换成 MessagesSquare（两片叠起来的对话框 = 这里不止一场对话），bot / 定时运行 / 悬浮
 * 会话保留自己的身份图标 —— 身份图标若顶掉折叠钮，它们的子会话在侧栏里就够不着了（bot 恰恰
 * 把活全交给子会话）。
 *
 * `detail`（手机布局的会话列表，2026-11-14 对标 iOS Mail 的邮件列表）：同一行换成两层 —— 上层是标题与行尾的时间，
 * 下层是两行灰色的摘要，行与行之间一条内缩的细线。**行首没有图标**，只有一列圆点（Mail 的未读点那一列）：
 * 有询问在等你 = 琥珀点（`data-pending-asks`），有没看的新回复 = 蓝点 / 出错红点（`data-unread`），都没有就空着。
 * 图标原来说的事换个地方说：在不在跑由摘要那一句说（调用方给「正在回复」），定时运行在标题前面一枚小的定时器，
 * 子会话的折叠钮是标题后面的「数量 + 箭头」。选中态不画（手机上列表与对话不同屏）。中断、目标的记号照旧在标题那一行。
 * 数据锚点：`data-session-detail` / `data-session-time` / `data-session-preview`（+ `data-preview-tone`）/ `data-row-dot`。
 */
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, Timer } from 'lucide-react'
import { RedactedText, RedactionSessionProvider, type SessionRunKind } from '@shuvix/chat-ui'
import { RowMenuButton } from './RowMenuButton'
import { SessionIcon, sessionIconShape } from './SessionIcon'

/** 目标记号（外圈 + 圆点）：这条会话是某个目标的管理员 */
function GoalGlyph(): React.JSX.Element {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" aria-hidden>
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.75" />
      <circle cx="8" cy="8" r="2.75" fill="currentColor" />
    </svg>
  )
}

export interface SessionItemProps {
  session: { id: string; title: string }
  active: boolean
  /**
   * 在跑的是哪一种（与收件箱同一套，见 SessionIcon）：`agent` = 这一轮在跑或有派发的 agent / 子会话轮次，
   * `resident` = 只剩后台命令开着；停着 = null。由容器把这一轮与后台任务合起来传入
   */
  run?: SessionRunKind | null
  /**
   * 上个进程退出时这条会话正在跑（P3-12，Q-P3-10 的侧栏圆点）：标题后一枚小圆点 + 悬浮提示。
   * 在跑的会话不显示（图标已经说明了一切）
   */
  interrupted?: boolean
  pendingCount?: number
  /**
   * 有你还没看的新回复（docs/inbox-read-state-design.md）：行尾一个蓝点（这一轮出错时红点，同收件箱）、标题加粗一档。
   * agent 在干活 / 有询问时不画点（优先级：询问 > agent 在干活 > 未读）—— 只剩后台命令开着时照画，agent 已经停了，
   * 它的回复你还没看；标题照样加粗
   */
  unread?: boolean
  /** 那条新回复是出错收场的（未读的点画成红色） */
  unreadFailed?: boolean
  /**
   * 这条会话是某个目标的管理员（`settings.goalManagerOf`，docs/goal-mode-design.md §16）：标一个 ◎。它忙不忙看行首的
   * 运行状态，和别的会话一样。询问徽标照旧排在最右，它更急
   */
  goalManager?: boolean
  /** 专注模式下淡化（由宿主计算后传入） */
  dim?: boolean
  /** 笔记本会话（绑定 md 文件）—— 显示笔记本图标，选中后中间区为 live-preview */
  isNotebook?: boolean
  /** bot 会话（绑定了 bot）—— 显示 bot 图标；与 isNotebook 互斥（创建时定死） */
  isBot?: boolean
  /** 触发器开出来的运行会话（settings.triggerRun）—— 图标换成定时器，其余与别的 bot 会话一样 */
  isTriggerRun?: boolean
  /** 子会话行：缩进一级（`sb-depth-1`，同知识库的子目录行）。其余与顶层行完全一致 */
  isSub?: boolean
  /** 拥有的子会话数（>0 时行首图标可点折叠 —— 普通会话换成 MessagesSquare；标题后跟一个计数） */
  subCount?: number
  /** 子会话折叠态（仅 subCount>0 时有意义） */
  subCollapsed?: boolean
  onToggleSubs?: (id: string) => void
  onSelect: (id: string) => void
  /** 行菜单（右键整行 / 点行尾的 ⋮ 走的是同一个回调）；缺省即无 ⋮ 也无右键 */
  onMenu?: (id: string, e: React.MouseEvent) => void
  /**
   * 行尾一小段灰字：这条会话在哪干活（bot 会话 —— 同一个 bot 的会话散在不同项目里，行上不标就分不清：项目名或「临时」）。
   * 缺省不画
   */
  location?: string
  /**
   * 两层的行（手机布局的会话列表）：`time` 是行尾的时间，`preview` 是标题下面的摘要（调用方已经按状态选好：
   * 在等你回答 / 正在运行 / 最后一条回复；没有就不画那一层）。`previewTone`：`waiting` 让「在等你回答」那一句换成
   * 警示色，`muted` 是「还没有消息」那种占位的淡字
   */
  detail?: {
    time: string
    preview?: React.ReactNode
    previewTone?: 'normal' | 'waiting' | 'muted'
  }
  // —— 桌面专属（可选） ——
  isPinned?: boolean
}

export function SessionItem({
  session,
  active,
  run = null,
  interrupted = false,
  pendingCount = 0,
  unread = false,
  unreadFailed = false,
  goalManager,
  dim = false,
  isNotebook = false,
  isBot = false,
  isTriggerRun = false,
  isSub = false,
  subCount = 0,
  subCollapsed = false,
  onToggleSubs,
  onSelect,
  onMenu,
  location,
  detail,
  isPinned = false
}: SessionItemProps): React.JSX.Element {
  const { t } = useTranslation()
  const runLabel =
    run === 'agent' ? t('sidebar.runAgent') : run === 'resident' ? t('sidebar.runResident') : ''
  // 行首图标说的是「这是哪种会话」与「它在不在跑、跑的是什么」；有子会话时它外面再包一层折叠钮（见下），
  // 那时在跑的说明并进折叠钮的提示里（图标自己的提示会盖住折叠钮的）
  const icon = (
    <SessionIcon
      shape={sessionIconShape({ isTriggerRun, isBot, isNotebook, isPinned, subCount })}
      run={run}
      active={active}
      className="sb-icon"
      label={subCount > 0 ? undefined : runLabel || undefined}
    />
  )
  const busy = run !== null
  const showUnread = unread && run !== 'agent' && pendingCount === 0
  // 标题那一行里靠右的记号（中断 / 目标 / 询问）有没有：行尾的时间、位置靠它决定要不要自己顶到右边
  const hasMark = (interrupted && !busy) || !!goalManager
  const title = (
    <span className={`truncate ${detail ? '' : 'flex-1 min-w-0'} ${unread ? 'font-semibold' : ''}`}>
      {/* 标题可能带自动脱敏的占位符（起标题的 agent 看到的是占位符）：按这一行的会话显示成标记 */}
      <RedactionSessionProvider sessionId={session.id}>
        <RedactedText text={session.title} />
      </RedactionSessionProvider>
    </span>
  )
  const subCountBadge =
    subCount > 0 ? (
      <span
        className={`shrink-0 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full text-[11px] font-normal tabular-nums transition-opacity ${
          subCollapsed
            ? 'bg-bg-tertiary/45 text-text-tertiary/80'
            : 'bg-bg-tertiary/30 text-text-tertiary/55'
        } ${onMenu && !active ? 'group-hover:opacity-0' : ''}`}
      >
        {subCount}
      </span>
    ) : null
  /** 标题那一行里的记号。`withUnread`：单层的行把未读的点、询问的徽标也排在这里；两层的行把这两样挪到行首那一列圆点里 */
  const marks = (withUnread: boolean): React.JSX.Element => (
    <>
      {interrupted && !busy && (
        <span
          data-interrupted=""
          title={t('sidebar.interrupted')}
          aria-label={t('sidebar.interrupted')}
          className="shrink-0 ml-auto h-1.5 w-1.5 rounded-full bg-warning"
        />
      )}
      {goalManager && (
        <span
          data-goal-mark="manager"
          title={t('goal.sidebarManager')}
          aria-label={t('goal.sidebarManager')}
          className={`shrink-0 flex items-center text-accent ${interrupted && !busy ? '' : 'ml-auto'}`}
        >
          <GoalGlyph />
        </span>
      )}
      {withUnread && showUnread && (
        <span
          data-unread={unreadFailed ? 'failed' : ''}
          title={unreadFailed ? t('inbox.failed') : t('sidebar.unread')}
          aria-label={unreadFailed ? t('inbox.failed') : t('sidebar.unread')}
          className={`shrink-0 h-[7px] w-[7px] rounded-full ${unreadFailed ? 'bg-error' : 'bg-accent'} ${
            location || (interrupted && !busy) || goalManager ? '' : 'ml-auto'
          }`}
        />
      )}
      {withUnread && pendingCount > 0 && (
        <span
          data-pending-asks={pendingCount}
          className={`flex items-center gap-1 shrink-0 ${
            (interrupted && !busy) || goalManager ? '' : 'ml-auto'
          }`}
        >
          <span className="relative flex h-1.5 w-1.5">
            <span className="absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75 animate-ping" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-amber-400" />
          </span>
          <span className="text-[9px] text-amber-400 font-semibold tabular-nums">
            {pendingCount}
          </span>
        </span>
      )}
    </>
  )
  return (
    <div
      onClick={() => onSelect(session.id)}
      onContextMenu={onMenu ? (e) => onMenu(session.id, e) : undefined}
      // 父子关系的稳定锚点：缩进与折叠态靠 class / 内联样式表达，
      // 它们会随样式调整变化 —— e2e 认这三个属性。折叠态另给一个是因为折叠只是把
      // AnimatedCollapse 的高度收成 0，子行仍在 DOM 里，光看有没有行判不出来
      data-session-row=""
      data-running={busy ? '' : undefined}
      data-run={run ?? undefined}
      data-trigger-run={isTriggerRun ? '' : undefined}
      data-sub={isSub ? '' : undefined}
      data-sub-count={subCount > 0 ? subCount : undefined}
      data-subs={subCount > 0 ? (subCollapsed ? 'collapsed' : 'expanded') : undefined}
      // 缩进口径与知识库一致（base.css 的 .sb-row）：子会话再进一级，图标对齐父行的标签
      className={`group relative sb-row cursor-pointer transition-[opacity,color,background-color] duration-150 ${detail ? 'sb-row-wrap sb-row-detail' : ''} ${isSub ? 'sb-depth-1' : ''} ${
        active && !detail
          ? 'bg-bg-active/80 text-text-primary font-medium'
          : `${unread ? 'text-text-primary' : 'text-text-secondary hover:text-text-primary'} hover:bg-bg-hover/60 ${dim ? 'opacity-30 hover:opacity-100' : ''}`
      }`}
    >
      {detail ? (
        // 两层的行：行首是一列圆点（询问 > 未读），与标题那一行同高；没有就空着，标题照样对齐
        <span data-row-dot="" className="sb-dot-slot">
          {pendingCount > 0 ? (
            <span
              data-pending-asks={pendingCount}
              title={t('inbox.asks', { count: pendingCount })}
              aria-label={t('inbox.asks', { count: pendingCount })}
              className="h-2 w-2 rounded-full bg-amber-400"
            />
          ) : showUnread ? (
            <span
              data-unread={unreadFailed ? 'failed' : ''}
              title={unreadFailed ? t('inbox.failed') : t('sidebar.unread')}
              aria-label={unreadFailed ? t('inbox.failed') : t('sidebar.unread')}
              className={`h-2 w-2 rounded-full ${unreadFailed ? 'bg-error' : 'bg-accent'}`}
            />
          ) : null}
        </span>
      ) : subCount > 0 ? (
        // 有子会话：图标本身就是折叠钮（同知识库目录行点图标展开），点行的其余部分照常
        // 打开这条会话。`data-subs-toggle` 是 e2e 认它的锚点 —— 钮里的图标随会话身份变
        <button
          data-subs-toggle=""
          onClick={(e) => {
            e.stopPropagation()
            onToggleSubs?.(session.id)
          }}
          title={[t('sidebar.subSessions', { count: subCount }), runLabel]
            .filter(Boolean)
            .join(' · ')}
          className="flex-shrink-0 -m-1 p-1 rounded hover:bg-bg-active"
        >
          {icon}
        </button>
      ) : (
        icon
      )}
      {detail ? (
        <div
          data-session-detail=""
          className="sb-label flex-1 min-w-0 border-b border-border-secondary/40"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {isTriggerRun && (
              <Timer
                className="h-[0.9em] w-[0.9em] shrink-0 text-text-tertiary"
                aria-hidden="true"
              />
            )}
            {title}
            {subCount > 0 && (
              // 子会话的折叠钮：数量 + 箭头（行首没有图标可包）
              <button
                data-subs-toggle=""
                onClick={(e) => {
                  e.stopPropagation()
                  onToggleSubs?.(session.id)
                }}
                title={t('sidebar.subSessions', { count: subCount })}
                aria-label={t('sidebar.subSessions', { count: subCount })}
                aria-expanded={!subCollapsed}
                className="-my-1 flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-1 text-[0.8em] tabular-nums text-text-tertiary active:bg-bg-hover"
              >
                {subCount}
                {subCollapsed ? (
                  <ChevronRight className="h-[1em] w-[1em]" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-[1em] w-[1em]" aria-hidden="true" />
                )}
              </button>
            )}
            {marks(false)}
            <span
              data-session-time=""
              className={`shrink-0 text-[0.8em] tabular-nums text-text-tertiary ${
                hasMark ? '' : 'ml-auto'
              }`}
            >
              {detail.time}
            </span>
          </div>
          {location && (
            <div
              data-session-location=""
              className="mt-0.5 truncate text-[0.8em] text-text-tertiary"
            >
              {location}
            </div>
          )}
          {detail.preview !== undefined && detail.preview !== null && detail.preview !== '' && (
            <div
              data-session-preview=""
              data-preview-tone={detail.previewTone ?? 'normal'}
              className={`mt-0.5 line-clamp-2 text-[0.85em] leading-snug ${
                detail.previewTone === 'waiting'
                  ? 'text-warning'
                  : detail.previewTone === 'muted'
                    ? 'text-text-tertiary'
                    : 'text-text-secondary'
              }`}
            >
              {detail.preview}
            </div>
          )}
        </div>
      ) : (
        <div
          className={`flex-1 min-w-0 flex items-center gap-1.5 ${
            onMenu ? (active ? 'pr-8' : subCount > 0 ? '' : 'group-hover:pr-8') : ''
          }`}
        >
          {title}
          {location && (
            <span
              data-session-location=""
              title={location}
              className={`min-w-0 max-w-[45%] shrink truncate text-[0.85em] text-text-tertiary ${
                active && onMenu ? 'hidden' : 'group-hover:invisible'
              }`}
            >
              {location}
            </span>
          )}
          {marks(true)}
          {subCountBadge}
        </div>
      )}
      {onMenu && (
        <RowMenuButton
          className={`absolute right-1 ${
            active ? 'opacity-45 hover:opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          onOpen={(e) => onMenu(session.id, e)}
        />
      )}
    </div>
  )
}
