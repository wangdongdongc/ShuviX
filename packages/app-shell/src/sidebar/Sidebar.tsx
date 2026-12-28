import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Settings } from 'lucide-react'
import { getChatApi, useChatStore } from '@shuvix/chat-ui'
import { useFocusDim } from './useFocusDim'
import {
  ProjectSessionGroups,
  TEMP_GROUP_KEY,
  type BotsSectionCaps,
  type DrillNav,
  type SidebarRuntimeEnvOption
} from './ProjectSessionGroups'
import type { ProjectRef } from './useProjects'
import type { KnowledgeGroupAdapter } from './KnowledgeTreeView'

export interface SidebarCaps {
  /** Electron 标题栏拖拽区 + macOS 顶部交通灯留白 */
  windowDrag?: boolean
  /** 会话项置顶（悬浮）徽标 */
  pin?: boolean
}

export interface SidebarProps {
  caps?: SidebarCaps
  /** 项目列表——由宿主经 useProjects() 提供，侧栏与日历视图共用同一份 */
  projects: ProjectRef[]
  /** 打开文件夹（宿主：选目录 → 建项目 → 新建会话；桌面 dialog，扩展 FSA）。建项目后经
   *  events 'project.changed' 自动刷新项目列表。入口：「项目」分节头的 ⋮ / 右键、没有项目时分节里那句提示、
   *  宿主菜单栏的「新建项目」—— 顶栏不再有那颗 + 按钮 */
  onOpenFolder: () => void | Promise<void>
  /** 打开设置（桌面开独立窗口）—— 底栏左侧常驻的那一行。Windows/Linux 的菜单栏默认隐藏，
   *  菜单里的「设置…」与 Ctrl+, 都很难被发现，这一行是那里唯一看得见的入口 */
  onOpenSettings: () => void
  /** 选中会话覆盖（桌面：若已悬浮则聚焦悬浮窗）；缺省 chatStore.setActiveSessionId */
  onSelectSession?: (id: string) => void
  onDeleteSession?: (id: string) => void
  /** 会话配置入口（桌面打开 SessionConfigDialog） */
  onConfigureSession?: (id: string) => void
  /** 会话 fork（行菜单「分支会话」）；不给则菜单里没有这一项 */
  onForkSession?: (id: string) => void
  /** 编辑项目（宿主经 overlays 自渲染对话框） */
  onEditProject?: (projectId: string) => void
  /** 已悬浮会话集合（caps.pin 时用于徽标 / 选中行为） */
  pinnedSessionIds?: Set<string>
  /** 底栏设置行右侧的额外按钮（桌面：更新提示） */
  footerActions?: React.ReactNode
  /** 分组列表前置插槽（桌面：资料库那几组，排在「Bots」「项目」分节之上） */
  groupsPrepend?: React.ReactNode
  /** 宿主弹窗插槽（项目编辑 / 会话配置 / 删除确认等） */
  overlays?: React.ReactNode
  /**
   * 「Bots」分节（桌面注入 window.api.bot 的窄投影）：bot 会话收拢在各自的 bot 名下，开新会话先选工作位置。
   * 缺省时整节不画（扩展没有 bot）
   */
  bots?: BotsSectionCaps
  /** 知识库能力（桌面注入）：每个项目组里的「项目知识库」子文件夹；缺省时不显示 */
  projectKnowledge?: KnowledgeGroupAdapter
  /** 可选运行环境列表（桌面注入）：非空时右键菜单「新建会话」下增加「在运行环境中新建」子菜单 */
  runtimeEnvironments?: SidebarRuntimeEnvOption[]
  /** 不画底部的设置栏（web 客户端的手机布局：设置是底部标签栏里单独的一页） */
  hideFooter?: boolean
  /**
   * 行的尺寸（base.css 的 .sb-row 那组变量）：`regular`（缺省，桌面 —— 照 Mail 侧栏定比例的 27px 一行）/ `touch`
   * （手机 —— 同一副排版放大到 40px、16px 字）
   */
  density?: 'regular' | 'touch'
  /**
   * 两层导航（手机布局，见 ProjectSessionGroups 的 `drill`）：顶层是导航行，进了某一组只画那一组。
   * 进组时列表回到顶上，退回顶层时回到离开前的位置；`groupsPrepend` 只在顶层画
   */
  drill?: DrillNav
  /**
   * 侧栏顶上那一行右端的内容（桌面：视图切换 SidebarViewSwitch）。给了就总有这一行 —— macOS 上它与交通灯同一行，
   * 别的平台是侧栏最上面单独的一行
   */
  header?: React.ReactNode
  /**
   * 会话列表之外的视图（桌面：收件箱、日历），画在列表的位置上；哪一个可见由宿主自己切（都挂着、只切显示）。
   * 与 `hideList` 成对：切到别的视图时会话列表藏起来但不卸载，回来时各组的展开状态与滚动位置都还在
   */
  extraViews?: React.ReactNode
  hideList?: boolean
}

/**
 * 侧边栏 —— macOS 拖拽带（按需）+ 知识库插槽 + 按项目分组的会话列表
 * （ProjectSessionGroups：「项目」与「临时对话」两个并列分节）+ 底部设置。
 * 项目/会话/事件经 getChatApi() 统一访问；宿主差异走 caps + 注入回调/插槽：
 *   - 打开文件夹、打开设置、选中（悬浮聚焦）、右键菜单、删除项目均注入；
 *   - 更新提示 / 弹窗经 footerActions / overlays 插槽。
 */
export function Sidebar({
  caps = {},
  projects,
  onOpenFolder,
  onOpenSettings,
  onSelectSession,
  onDeleteSession,
  onConfigureSession,
  onForkSession,
  onEditProject,
  pinnedSessionIds,
  footerActions,
  groupsPrepend,
  overlays,
  bots,
  projectKnowledge,
  runtimeEnvironments,
  hideFooter = false,
  density = 'regular',
  drill,
  header,
  extraViews,
  hideList = false
}: SidebarProps): React.JSX.Element {
  const { t } = useTranslation()
  const { dim } = useFocusDim()

  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())
  const initialCollapseApplied = useRef(false)

  // 首次加载项目后默认折叠所有项目组；临时对话组保持展开 —— 它是最常用的落点
  useEffect(() => {
    if (initialCollapseApplied.current || projects.length === 0) return
    initialCollapseApplied.current = true
    const initial = new Set<string>(projects.map((p) => p.id))
    // 项目首次异步加载后只跑一次（initialCollapseApplied 守卫），非每渲染同步级联
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCollapsedGroups(initial)
  }, [projects])

  // 建会话后的统一收尾：刷新列表、选中新会话、自动展开所在组
  const afterCreate = async (sessionId: string, projectId: string | null): Promise<void> => {
    useChatStore.getState().setSessions(await getChatApi().session.list())
    useChatStore.getState().setActiveSessionId(sessionId)
    const groupKey = projectId ?? TEMP_GROUP_KEY
    setCollapsedGroups((prev) => {
      if (!prev.has(groupKey)) return prev
      const next = new Set(prev)
      next.delete(groupKey)
      return next
    })
  }

  // 在指定项目下新建会话（统一经 getChatApi）
  const handleNewChat = async (
    projectId: string | null,
    options?: { runtimeEnvId?: string }
  ): Promise<void> => {
    const session = await getChatApi().session.create({
      projectId: projectId ?? null,
      ...(options?.runtimeEnvId ? { runtimeEnvId: options.runtimeEnvId } : {})
    })
    await afterCreate(session.id, projectId)
  }

  // 菜单栏「新建对话 / 新建项目」（桌面原生菜单；扩展适配器为 no-op）
  useEffect(() => {
    const offChat = getChatApi().app.onNewChat(() => {
      const store = useChatStore.getState()
      const active = store.sessions.find((s) => s.id === store.activeSessionId)
      void handleNewChat(active?.projectId ?? null)
    })
    const offProject = getChatApi().app.onNewProject(() => void onOpenFolder())
    return () => {
      offChat()
      offProject()
    }
  })

  const toggleGroup = (key: string): void =>
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  // 两层导航：同一个滚动容器先后画顶层与某一组 —— 进组回到顶上，退回顶层回到离开前的位置。
  // 顶层的位置在滚动时记：等到进组那一刻再读就晚了 —— 组里内容短，浏览器已经把位置压回去了
  const scrollerRef = useRef<HTMLDivElement>(null)
  const indexScrollTop = useRef(0)
  const drillScope = drill?.scope ?? null
  const lastScope = useRef<string | null>(null)
  useLayoutEffect(() => {
    const el = scrollerRef.current
    const prev = lastScope.current
    lastScope.current = drillScope
    if (!el || prev === drillScope) return
    if (drillScope) {
      el.scrollTop = 0
    } else {
      el.scrollTop = indexScrollTop.current
    }
  }, [drillScope])
  // 切到别的视图时列表整块 display:none：Chromium 回来时会还原滚动位置，别的浏览器（web 客户端）不一定 ——
  // 藏之前记下、回来时写回
  const listScrollTop = useRef(0)
  const wasHidden = useRef(false)
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (el && wasHidden.current && !hideList) el.scrollTop = listScrollTop.current
    wasHidden.current = hideList
  }, [hideList])
  const trackIndexScroll = drill
    ? (e: React.UIEvent<HTMLDivElement>): void => {
        if (lastScope.current === null) indexScrollTop.current = e.currentTarget.scrollTop
      }
    : undefined

  const platform = getChatApi().app.platform
  // 拖拽带只在 macOS 有意义（hiddenInset 交通灯留白 + app-region: drag）；
  // Windows 是原生标题栏，app-region 惰性，留条空带纯属占位
  const needDragStrip = !!caps.windowDrag && platform === 'darwin'
  const drag = needDragStrip ? 'titlebar-drag' : ''
  const topPad = needDragStrip ? 'pt-10' : 'pt-3'
  // 顶栏只剩 macOS 的交通灯拖拽带：Windows 上整行消失
  const showHeader = needDragStrip

  return (
    <div
      data-sidebar-density={density}
      data-sidebar-surface=""
      className={`flex flex-col h-full ${density === 'touch' ? '' : 'bg-bg-secondary/50'}`}
    >
      {/* 窗口拖拽带（macOS）；打开文件夹在「项目」分节头的菜单里 */}
      {header ? (
        // 顶上那一行：macOS 上左边是交通灯的留白、整行可拖，右端的内容自己不可拖；别的平台就是一行
        <div
          data-sidebar-header=""
          className={`${drag} flex flex-shrink-0 items-center justify-end pr-2.5 h-11 ${
            needDragStrip ? 'pl-20' : 'pl-2.5'
          } transition-opacity duration-200 ${dim ? 'opacity-30 hover:opacity-100' : ''}`}
        >
          <div className="titlebar-no-drag flex items-center">{header}</div>
        </div>
      ) : (
        showHeader && (
          <div
            className={`${drag} flex items-center pl-3 pr-2 pb-2 ${topPad} transition-opacity duration-200 ${dim ? 'opacity-30 hover:opacity-100' : ''}`}
          />
        )
      )}

      {/* 会话列表 */}
      {/* 左右同宽的边：选中的那一块是内缩的圆角块（Finder），两边要对称 */}
      <div
        ref={scrollerRef}
        onScroll={(e) => {
          if (!hideList) listScrollTop.current = e.currentTarget.scrollTop
          trackIndexScroll?.(e)
        }}
        data-sidebar-list=""
        className={`flex-1 overflow-y-auto no-scrollbar ${density === 'touch' ? 'px-3 pb-4' : 'px-2.5 pb-3'}`}
        style={hideList ? { display: 'none' } : undefined}
      >
        {drillScope || drill?.query?.trim() ? null : groupsPrepend}
        {/* 一个会话、一个项目都没有（全新安装）也是这一套分节：「项目」里是「打开一个文件夹作为项目」，
            「聊天」里是一行「新对话」—— 两种对话的入口都看得见，web 客户端没有菜单栏可退 */}
        <ProjectSessionGroups
          projects={projects}
          collapsed={collapsedGroups}
          onToggleGroup={toggleGroup}
          onNewChat={(pid, opts) => void handleNewChat(pid, opts)}
          runtimeEnvironments={runtimeEnvironments}
          bots={bots}
          onSelect={onSelectSession}
          onDelete={onDeleteSession}
          onEditProject={onEditProject}
          onConfigureSession={onConfigureSession}
          onForkSession={onForkSession}
          projectsSection={{
            // 上方有插槽时才画分隔线（没有插槽时线会贴在列表最顶上）
            dividerAbove: !!groupsPrepend,
            onNewProject: () => void onOpenFolder()
          }}
          caps={{ pin: caps.pin }}
          pinnedSessionIds={pinnedSessionIds}
          projectKnowledge={projectKnowledge}
          drill={drill}
        />
      </div>

      {extraViews}

      {/* 底部设置栏 + 宿主额外按钮（桌面更新提示） */}
      {!hideFooter && (
        <div
          data-sidebar-footer=""
          className={`flex items-center gap-1 px-2 py-1.5 border-t border-border-secondary/30 transition-opacity duration-200 ${dim ? 'opacity-30 hover:opacity-100' : ''}`}
        >
          <button
            onClick={() => onOpenSettings()}
            className="flex items-center gap-2.5 flex-1 min-h-9 px-3 rounded-lg text-[13px] text-text-tertiary hover:bg-bg-hover/60 hover:text-text-secondary active:bg-bg-active/70 transition-colors"
            data-sidebar-settings
          >
            <Settings size={15} className="text-text-tertiary/70" />
            <span>{t('sidebar.settings')}</span>
          </button>
          {footerActions}
        </div>
      )}

      {overlays}
    </div>
  )
}
