import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpCircle } from 'lucide-react'
import { forkRefusalKey, getChatApi, useChatStore, useSessionFork } from '@shuvix/chat-ui'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { isSkillProjectId } from '@shuvix/chat-protocol/skillNotes'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  Sidebar as SharedSidebar,
  AgentGroup,
  type AgentGroupAdapter,
  HookGroup,
  type HookGroupAdapter,
  InboxPanel,
  SidebarViewSwitch,
  type SidebarView,
  useInboxSections,
  PolicyGroup,
  type PolicyGroupAdapter,
  type BotGroupAdapter,
  type BotsSectionCaps,
  type DrillNav,
  type LibraryDrill,
  LIBRARY_KNOWLEDGE_BASE_PREFIX,
  LibraryTimeline,
  KnowledgeGroup,
  type KnowledgeGroupAdapter,
  SkillGroup,
  type SkillGroupAdapter,
  type SkillGroupFolder,
  useFocusDim,
  useProjects,
  useSessionDelete,
  SessionConfigDialog
} from '@shuvix/app-shell'
import { useUpdateStore } from '../../stores/updateStore'
import { usePinChatStore } from '../../stores/pinChatStore'
import { useRuntimeEnvStore } from '../../stores/runtimeEnvStore'
import { useSidebarViewStore, type SidebarLibraryTab } from '../../stores/sidebarViewStore'
import { useWidgetStore } from '../../stores/widgetStore'
import { useTrackingAdapter } from '../../host/useTrackingAdapter'
import { CalendarPanel } from '../browser/CalendarPanel'
import { WidgetPanel } from '../browser/WidgetPanel'
import { ProjectEditDialog } from './ProjectEditDialog'
import { newAgentTemplate } from './agentTemplate'
import { newHookTemplate } from './hookTemplate'
import { newPolicyTemplate } from './policyTemplate'
import { SkillDirDialog } from './SkillDirDialog'
import { ConfirmDialog } from '../common/ConfirmDialog'
import { fileNameOf, uniqueName } from '../common/registryFiles'
import {
  archiveBot,
  createBot,
  newBotSession,
  openBotNote,
  pickFolderAsProject
} from './botGroupActions'

/**
 * 桌面侧边栏 —— 薄封装共享 <Sidebar>，注入桌面专属能力：
 *   - 窗口拖拽 / 置顶徽标 / 分享·Telegram 徽标（caps）
 *   - 打开文件夹走 Electron 目录对话框；置顶会话选中时聚焦悬浮窗
 *   - 会话/分组右键菜单由共享组件统一渲染（桌面经 ContextMenuProvider 注入原生渲染器）
 *   - 会话配置弹窗、项目编辑弹窗
 *   - 「Bots」分节（经 `bots` 交给共享侧栏，接 window.api.bot.*：一个 bot 一组，bot 会话只归属 bot、收拢在它名下；
 *     开新会话先选工作位置；「编辑 bot」开 / 复用那份文件的笔记本会话，删除的确认框在这里）
 *   - 资料库分组：智能体档案置顶分组（AgentGroup，接 window.api.subAgent.*；
 *     用户档案点行开可编辑的笔记本，内置档案点行开**随包发布那份 md 的只读笔记本**，右键才是
 *     「创建覆盖副本」）+ 安全策略置顶分组（PolicyGroup，接 window.api.policy.*；用户策略点行开
 *     可编辑的笔记本，内置策略点行开**随包发布那份 md 的只读笔记本**，右键才是「创建覆盖副本」）
 *     + Hooks 置顶分组（HookGroup，接 window.api.hook.*，与策略组同形同构）
 *     + 技能置顶分组（SkillGroup，接 window.api.skill.*；目录成行、默认目录的
 *     技能平铺，点行开那个技能 SKILL.md 的笔记本，启用开关与增删在菜单里）+ 知识库置顶分组
 *     （KnowledgeGroup，接 window.api.knowledge.*，点行开 / 复用条目的笔记本会话）。
 *     分组顺序：agents → policies → hooks → skills → knowledge（e2e PS-H2 钉死）
 *   - 底部更新提示。侧栏只有项目视图 —— 日历已迁至右面板 Calendar tab（CalendarPanel）
 *   - 归档项目的恢复 / 删除已移至「设置 → 已归档 → 项目」
 */
export interface SidebarProps {
  /**
   * 画哪一部分（web 客户端的手机布局把侧栏拆成两页）：`full` = 桌面整条侧栏（缺省）；`sessions` = 只有项目与
   * 临时会话；`library` = 只有 Bots / 智能体 / 安全策略 / Hooks / 技能 / 知识库这些分组
   */
  mode?: 'full' | 'sessions' | 'library'
  /** 用户从这里打开了一个会话（含笔记本会话；同一个会话再点一次也算）—— 手机布局据此推入对话页 */
  onOpenSession?: (sessionId: string) => void
  /**
   * 两层导航（手机布局的会话页，`mode="sessions"` 时用；见 app-shell Sidebar 的 `drill`）：顶层是导航行，
   * 进了某一组只画那一组的会话
   */
  drill?: DrillNav
  /**
   * 资料库的两层导航（手机布局的资料库页，`mode="library"` 时用；见 app-shell LibraryPage）：顶层是各组的导航行，
   * 进了某一组只画那一组的那一页。缺省 = 各组就地展开的树
   */
  libraryDrill?: LibraryDrill
  /**
   * 「项目配置」换一种开法（手机布局：整屏推入的项目设置页）；缺省 = 桌面那个居中的对话框
   */
  onEditProject?: (projectId: string) => void
  /**
   * 主对话区是否与侧栏并排同步显示且可直接操作（宽屏桌面且当前会话未悬浮占位 = true；
   * 抽屉遮罩 / 手机布局 / 当前会话悬浮占位 = false）。透传给收件箱以抑制当前会话的重复交互卡片
   */
  chatVisible?: boolean
}

const LIBRARY_TABS: readonly { key: SidebarLibraryTab; labelKey: string }[] = [
  { key: 'config', labelKey: 'library.configTab' },
  { key: 'files', labelKey: 'library.tab' },
  { key: 'widgets', labelKey: 'panel.widget' }
]

/**
 * 桌面侧栏「资料库」视图 —— 顶部极简下划线二级 Tab（配置 / 文件 / 小组件），避免与顶栏胶囊撞车：
 *   - 配置（config）：智能体 / 安全策略 / Hooks / 技能 / 知识库；
 *   - 文件（files）：全局文件时间线（LibraryTimeline）；
 *   - 小组件（widgets）：小组件列表（WidgetPanel，点击统一在独立窗口打开）。
 * 三个子面板均首次切到才挂载，之后保活并用 display:none 切换，保留各自的滚动与展开态。
 */
function SidebarLibraryPane({
  active,
  library,
  onSelectSession
}: {
  active: boolean
  library: React.ReactNode
  onSelectSession: (id: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const libraryTab = useSidebarViewStore((st) => st.libraryTab)
  const setLibraryTab = useSidebarViewStore((st) => st.setLibraryTab)
  const hasRunningWidget = useWidgetStore(
    (st) => !!st.serverStatus?.running && (st.serverStatus.registeredIds?.length ?? 0) > 0
  )
  const { dim } = useFocusDim()
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<SidebarLibraryTab>>(
    () => new Set([libraryTab])
  )
  if (!mountedTabs.has(libraryTab)) setMountedTabs(new Set([...mountedTabs, libraryTab]))

  return (
    <div className="group/library flex h-full flex-col overflow-hidden">
      <div
        role="tablist"
        data-library-tabs=""
        className="flex h-10 flex-shrink-0 items-stretch gap-4 border-b border-border-secondary/30 px-3"
      >
        {LIBRARY_TABS.map(({ key, labelKey }) => {
          const isCurrent = libraryTab === key
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              data-library-tab={key}
              data-active={isCurrent ? '' : undefined}
              onClick={() => {
                if (!isCurrent) setLibraryTab(key)
              }}
              className={`relative flex items-center gap-1 px-1 text-[13px] font-medium transition-all duration-200 ${
                isCurrent
                  ? 'text-text-primary'
                  : `text-text-tertiary hover:text-text-secondary ${
                      dim
                        ? 'opacity-50 group-hover/library:opacity-100 group-focus-within/library:opacity-100 hover:opacity-100'
                        : ''
                    }`
              }`}
            >
              <span>{t(labelKey)}</span>
              {key === 'widgets' && hasRunningWidget && (
                <span
                  data-library-tab-running=""
                  className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                  aria-hidden="true"
                />
              )}
              {isCurrent && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] rounded-t bg-accent" />
              )}
            </button>
          )
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {mountedTabs.has('config') && (
          <div
            data-sidebar-library=""
            className="h-full overflow-y-auto no-scrollbar px-2.5 pb-3"
            style={{
              paddingTop: 'var(--sb-section-space)',
              ...(libraryTab === 'config' ? {} : { display: 'none' })
            }}
          >
            {library}
          </div>
        )}
        {mountedTabs.has('files') && (
          <div
            data-sidebar-library-files=""
            className="h-full"
            style={libraryTab === 'files' ? undefined : { display: 'none' }}
          >
            <LibraryTimeline
              active={active && libraryTab === 'files'}
              onOpenSession={onSelectSession}
              onRevealPath={(p) => void window.api.app.revealPath(p)}
              focusSessionId={dim ? activeSessionId : null}
            />
          </div>
        )}
        {mountedTabs.has('widgets') && (
          <div
            data-sidebar-library-widgets=""
            className="h-full"
            style={libraryTab === 'widgets' ? undefined : { display: 'none' }}
          >
            <WidgetPanel />
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 侧栏的另几种视图（收件箱、日历、资料库）：收件箱与日历原先是右侧面板里的两个标签，组件与里面的交互一点没变，只是
 * 换到了侧栏里（2026-11-16）；资料库那几组原先是会话那棵树最上面的一节，2026-11-22 起是第四种视图，文件时间线
 * 也并入资料库作为二级子标签。头一次切到哪一种才挂哪一种，之后一直挂着、只切显示 —— 切回来时滚动位置、展开的
 * 询问卡片与分组都还在。
 */
function SidebarExtraViews({
  view,
  library,
  onSelectSession,
  chatVisible
}: {
  view: SidebarView
  library: React.ReactNode
  onSelectSession: (id: string) => void
  chatVisible?: boolean
}): React.JSX.Element {
  const selectSession = useChatStore((s) => s.setActiveSessionId)
  const trackingAdapter = useTrackingAdapter(selectSession)
  const [mounted, setMounted] = useState<ReadonlySet<SidebarView>>(() => new Set([view]))
  if (!mounted.has(view)) setMounted(new Set([...mounted, view]))
  const pane = (key: SidebarView, node: React.ReactNode): React.ReactNode =>
    mounted.has(key) && (
      <div
        data-sidebar-view-pane={key}
        className="min-h-0 flex-1"
        style={view === key ? undefined : { display: 'none' }}
      >
        {node}
      </div>
    )
  return (
    <>
      {pane('inbox', <InboxPanel tracking={trackingAdapter} chatVisible={chatVisible} />)}
      {pane('calendar', <CalendarPanel />)}
      {pane(
        'library',
        <SidebarLibraryPane
          active={view === 'library'}
          library={library}
          onSelectSession={onSelectSession}
        />
      )}
    </>
  )
}

export function Sidebar({
  mode = 'full',
  onOpenSession,
  drill,
  libraryDrill,
  onEditProject,
  chatVisible = false
}: SidebarProps = {}): React.JSX.Element {
  const { t } = useTranslation()
  const full = mode === 'full'
  // 侧栏的四种视图（会话 / 收件箱 / 日历 / 资料库）：只有桌面整条侧栏有；手机的会话页自己画切换
  const view = useSidebarViewStore((st) => st.view)
  const setView = useSidebarViewStore((st) => st.setView)
  const { waiting, unread } = useInboxSections()
  const storeSetActiveSessionId = useChatStore((s) => s.setActiveSessionId)
  const onOpenSessionRef = useRef(onOpenSession)
  useEffect(() => {
    onOpenSessionRef.current = onOpenSession
  }, [onOpenSession])
  /** 选中会话（侧栏里所有「打开」都经它）；有 onOpenSession 时一并告知 */
  const setActiveSessionId = useCallback(
    (id: string | null): void => {
      storeSetActiveSessionId(id)
      if (id) onOpenSessionRef.current?.(id)
    },
    [storeSetActiveSessionId]
  )
  const { projects, archivedProjects } = useProjects()
  const pinnedSessionIds = usePinChatStore((s) => s.pinnedSessionIds)
  const runtimeEnvironments = useRuntimeEnvStore((s) => s.environments)
  const runtimeEnvStatuses = useRuntimeEnvStore((s) => s.statuses)
  const defaultRuntimeEnvId = useRuntimeEnvStore((s) => s.defaultEnvironmentId)
  // 方案 A：仅当存在至少 1 个「已就绪」自定义运行环境时，右键菜单才展示「在运行环境中新建」子菜单
  const sidebarRuntimeEnvs = useMemo(() => {
    const readyEnvs = runtimeEnvironments.filter(
      (env) =>
        env.id === HOST_ENVIRONMENT_ID ||
        (runtimeEnvStatuses[env.id]?.readiness ?? 'ready') === 'ready'
    )
    if (readyEnvs.length < 2 || !readyEnvs.some((e) => e.id !== HOST_ENVIRONMENT_ID))
      return undefined
    return readyEnvs.map((env) => ({
      id: env.id,
      name: env.id === HOST_ENVIRONMENT_ID ? t('runtimeEnv.hostName') : env.name,
      isDefault: env.id === defaultRuntimeEnvId
    }))
  }, [runtimeEnvironments, runtimeEnvStatuses, defaultRuntimeEnvId, t])
  const updateEvent = useUpdateStore((s) => s.updateEvent)
  const hasUpdate = updateEvent?.type === 'available' || updateEvent?.type === 'ready'
  const { requestDelete: handleDelete, deleteDialog } = useSessionDelete()

  const [editingProjectId, setEditingProjectId] = useState<string | null>(null)
  const [configuringSessionId, setConfiguringSessionId] = useState<string | null>(null)
  /** 待确认删除的 bot 文件（解析不过 / 被同名遮蔽的那份，按文件名） */
  const [confirmingBotDelete, setConfirmingBotDelete] = useState<{ fileName: string } | null>(null)
  /** 待确认删除的「找不到 bot 文件」那一组的会话 */
  const [confirmingBotSessionsDelete, setConfirmingBotSessionsDelete] = useState<{
    name: string
    count: number
  } | null>(null)
  /** 待确认删除的智能体档案（按名删生效的那份）或按文件名删（非法 / 同名里被遮蔽的那份） */
  const [confirmingAgentDelete, setConfirmingAgentDelete] = useState<
    { name: string; displayName: string; fileName: string } | { fileName: string } | null
  >(null)
  /** 待确认删除的用户策略（按名删生效的那份）或按文件名删（非法 / 同名里被遮蔽的那份） */
  const [confirmingPolicyDelete, setConfirmingPolicyDelete] = useState<
    { name: string; displayName: string; fileName: string } | { fileName: string } | null
  >(null)
  /** 待确认删除的用户 hook（按名删生效的那份）或按文件名删（非法 / 同名里被遮蔽的那份） */
  const [confirmingHookDelete, setConfirmingHookDelete] = useState<
    { name: string; displayName: string; fileName: string } | { fileName: string } | null
  >(null)
  /** 待确认删除的技能（整个子目录）或待移除的外部技能目录 */
  const [confirmingSkill, setConfirmingSkill] = useState<
    { kind: 'skill'; name: string } | { kind: 'dir'; dirName: string } | null
  >(null)
  /** 已选好目录、正在给它取名（添加外部技能目录的第二步） */
  const [namingSkillDir, setNamingSkillDir] = useState<string | null>(null)

  // 在指定项目下新建会话（文件夹流程用）
  const handleNewChat = async (projectId: string | null): Promise<void> => {
    const session = await getChatApi().session.create({ projectId: projectId ?? null })
    useChatStore.getState().setSessions(await getChatApi().session.list())
    setActiveSessionId(session.id)
  }

  /** 打开文件夹并创建为项目（已存在同路径则复用），随后新建会话 */
  const handleOpenFolder = async (): Promise<void> => {
    const projectId = await pickFolderAsProject()
    if (projectId) await handleNewChat(projectId)
  }

  /** 选中会话；若已悬浮则同时把悬浮窗拉到前台 */
  const handleSelectSession = (id: string): void => {
    setActiveSessionId(id)
    if (pinnedSessionIds.has(id)) void window.api.pinChat.focus(id)
  }

  /** 会话 fork（行菜单「分支会话」：整段当前对话复制成一条新会话）：建好就选中；被拒在 overlays 里说一声 */
  const { forkSession, forkError, clearForkError } = useSessionFork(handleSelectSession)

  /**
   * 「Bots」分节能力注入 —— 清单 = 合法 bot + 被同名遮蔽的 + 无法解析的文件。「编辑 bot」/ 新建一份都是打开那份
   * 文件的**笔记本会话**（main 侧去重，隐藏项目 `__bots__`）；「新对话」建的是一条**普通有根会话**（`settings.bot`，
   * 根档案由形态推导成基座 `bot`；只归属 bot，选的项目记成工作项目的引用）；删除先弹确认框（见 overlays），真删掉后
   * bot.changed 事件让分节重扫。引用必须稳定（useMemo）：分节以 adapter 为扫描依赖。
   */
  const botGroupAdapter = useMemo<BotGroupAdapter>(
    () => ({
      list: () => window.api.bot.list(),
      open: (fileName, title) => openBotNote(fileName, title, setActiveSessionId),
      create: () => createBot(setActiveSessionId),
      openFolder: () => window.api.bot.openFolder(),
      newSession: (name, location) => newBotSession(name, location, setActiveSessionId),
      archive: (bot) => archiveBot(bot, setActiveSessionId),
      deleteFile: (fileName) => setConfirmingBotDelete({ fileName }),
      deleteSessions: (name, count) => setConfirmingBotSessionsDelete({ name, count })
    }),
    [setActiveSessionId]
  )

  /** 跟踪项分组（实验，只在手机的资料库页里：桌面的跟踪项在收件箱的「跟踪中」一节） */

  /**
   * 确认删除：删掉的正是主区开着的那份文件的笔记本时顺手离开它 —— 留着接着打字，自动保存会把
   * 刚删掉的文件写回来。
   */
  const handleBotDelete = async (target: { fileName: string }): Promise<void> => {
    setConfirmingBotDelete(null)
    const r = await window.api.bot.deleteByFile({ fileName: target.fileName })
    if (!r.success) return
    const { sessions, activeSessionId } = useChatStore.getState()
    const active = sessions.find((s) => s.id === activeSessionId)
    if (
      active?.projectId === REGISTRY_NOTE_PROJECT_IDS.bot &&
      active.settings.notebookPath === target.fileName
    ) {
      setActiveSessionId(null)
    }
  }

  /** 确认删除找不到 bot 文件的那一组会话：主区开着其中一条时先离开它，再一条条删 */
  const handleBotSessionsDelete = async (target: { name: string }): Promise<void> => {
    setConfirmingBotSessionsDelete(null)
    const { sessions, activeSessionId } = useChatStore.getState()
    const active = sessions.find((s) => s.id === activeSessionId)
    const root = active?.parentId ? sessions.find((s) => s.id === active.parentId) : active
    if (root && !root.parentId && root.settings.bot === target.name) setActiveSessionId(null)
    await window.api.bot.deleteSessions({ name: target.name })
    useChatStore.getState().setSessions(await getChatApi().session.list())
  }

  /**
   * 智能体档案分组能力注入 —— 清单 = 一次同名裁决的全部份数（`subAgent.list`）+ 无法解析的文件。
   * 用户档案点一行 / 新建一份 / 建覆盖副本，落点都是那份文件的**笔记本会话**（main 侧去重，
   * 隐藏项目 `__agents__`）；内置档案的 md 随包发布在应用包里（运行时读的就是它），点行开的是
   * 它的**只读**笔记本（载体 `__agents_builtin__`，main 侧按名挑当前语言那一版）。
   * 新建与覆盖副本共用 `createSource` 这一个写入口（非法一律拒绝），建好后按名回查文件名再开笔记。
   * 删除先弹确认框（见 overlays），真删掉后 `agent.changed` 让分组重扫。
   * 引用必须稳定（useMemo）：分组以 adapter 为扫描依赖。
   */
  const agentGroupAdapter = useMemo<AgentGroupAdapter>(() => {
    /** 打开一份档案 md 的笔记本会话并选中它（用户档案与内置档案只差 main 侧那一步怎么找文件） */
    const openNoteWith = async (open: () => Promise<{ id: string }>): Promise<void> => {
      let session: { id: string }
      try {
        session = await open()
      } catch {
        return // 文件已不在（清单过期）—— agent.changed / 聚焦重扫会把这一行拿掉
      }
      useChatStore.getState().setSessions(await getChatApi().session.list())
      setActiveSessionId(session.id)
    }
    const openNote = (fileName: string, title?: string): Promise<void> =>
      openNoteWith(() => window.api.subAgent.openNote({ fileName, title }))
    /** 落一份新的用户档案并打开它：createSource 只回名字，文件名回查列表（派生时可能加了后缀） */
    const createAndOpen = async (text: string): Promise<void> => {
      const r = await window.api.subAgent.createSource({ text })
      if (!r.success || !r.name) return
      const hit = (await window.api.subAgent.list()).find(
        (a) => a.source === 'user' && a.name === r.name
      )
      if (hit) await openNote(fileNameOf(hit.basePath), hit.displayName)
    }
    return {
      list: async () => {
        const [list, invalid] = await Promise.all([
          window.api.subAgent.list(),
          window.api.subAgent.listInvalid()
        ])
        return {
          agents: list.map((a) => ({
            name: a.name,
            displayName: a.displayName || a.name,
            description: a.description,
            source: a.source,
            // 两种档案的 basePath 都是真实文件：用户的在 ~/.shuvix/agents，内置的在应用包里
            // （运行时按语言挑中的那一份）—— 行按文件名认，点行开的就是这份 md 的笔记本
            fileName: fileNameOf(a.basePath),
            ...(a.overridden ? { overridden: true } : {}),
            ...(a.overriddenBy ? { overriddenBy: a.overriddenBy } : {})
          })),
          invalid
        }
      },
      open: openNote,
      openBuiltin: (agent) =>
        openNoteWith(() =>
          window.api.subAgent.openBuiltinNote({ name: agent.name, title: agent.displayName })
        ),
      create: async () => {
        const taken = (await window.api.subAgent.list()).map((a) => a.name)
        await createAndOpen(newAgentTemplate(t, uniqueName('my-agent', taken)))
      },
      createOverride: async (agent) => {
        const r = await window.api.subAgent.getSource({ name: agent.name, source: 'builtin' })
        if ('error' in r) return
        await createAndOpen(r.text)
      },
      openFolder: () => window.api.subAgent.openFolder(),
      delete: (agent) =>
        setConfirmingAgentDelete({
          name: agent.name,
          displayName: agent.displayName,
          fileName: agent.fileName
        }),
      deleteFile: (fileName) => setConfirmingAgentDelete({ fileName })
    }
  }, [setActiveSessionId, t])

  /**
   * 确认删除档案：按名删的是生效的那份（删掉后同名内置自动恢复生效），按文件名删的是非法的 /
   * 同名里被遮蔽的那份。删掉的正是主区开着的那份文件的笔记本时顺手离开它 —— 留着接着打字，
   * 自动保存会把刚删掉的文件写回来。
   */
  const handleAgentDelete = async (
    target: { name: string; fileName: string } | { fileName: string }
  ): Promise<void> => {
    setConfirmingAgentDelete(null)
    const r =
      'name' in target
        ? await window.api.subAgent.delete({ name: target.name })
        : await window.api.subAgent.deleteByFile({ fileName: target.fileName })
    if (!r.success) return
    const { sessions, activeSessionId } = useChatStore.getState()
    const active = sessions.find((s) => s.id === activeSessionId)
    if (
      active?.projectId === REGISTRY_NOTE_PROJECT_IDS.agent &&
      active.settings.notebookPath === target.fileName
    ) {
      setActiveSessionId(null)
    }
  }

  /**
   * 安全策略分组能力注入 —— 清单 = 一次同名裁决的全部份数（`policy.list`）+ 无法解析的文件。
   * 用户策略点一行 / 新建一份 / 建覆盖副本，落点都是那份文件的**笔记本会话**（main 侧去重，
   * 隐藏项目 `__policies__`）；内置策略的 md 随包发布在应用包里（运行时读的就是它），点行开的是
   * 它的**只读**笔记本（载体 `__policies_builtin__`，main 侧按名挑当前语言那一版）。
   * 新建与覆盖副本共用 `policy.create` 这一个写入口（非法一律拒绝），建好后按名回查文件名再开笔记。
   * 删除先弹确认框（见 overlays），真删掉后 `policy.changed` 让分组重扫。
   * 引用必须稳定（useMemo）：分组以 adapter 为扫描依赖。
   */
  const policyGroupAdapter = useMemo<PolicyGroupAdapter>(() => {
    /** 打开一份策略 md 的笔记本会话并选中它（用户策略与内置策略只差 main 侧那一步怎么找文件） */
    const openNoteWith = async (open: () => Promise<{ id: string }>): Promise<void> => {
      let session: { id: string }
      try {
        session = await open()
      } catch {
        return // 文件已不在（清单过期）—— policy.changed / 聚焦重扫会把这一行拿掉
      }
      useChatStore.getState().setSessions(await getChatApi().session.list())
      setActiveSessionId(session.id)
    }
    const openNote = (fileName: string, title?: string): Promise<void> =>
      openNoteWith(() => window.api.policy.openNote({ fileName, title }))
    /** 落一份新的用户策略并打开它：create 只回名字，文件名回查列表（派生时可能加了后缀） */
    const createAndOpen = async (text: string): Promise<void> => {
      const r = await window.api.policy.create({ text })
      if (!r.success || !r.name) return
      const hit = (await window.api.policy.list()).find(
        (p) => p.source === 'user' && p.name === r.name
      )
      if (hit) await openNote(fileNameOf(hit.basePath), hit.displayName)
    }
    return {
      list: async () => {
        const [list, invalid] = await Promise.all([
          window.api.policy.list(),
          window.api.policy.listInvalid()
        ])
        return {
          policies: list.map((p) => ({
            name: p.name,
            displayName: p.displayName || p.name,
            description: p.description,
            source: p.source,
            // 两种策略的 basePath 都是真实文件：用户的在 ~/.shuvix/policies，内置的在应用包里
            // （运行时按语言挑中的那一份）—— 行按文件名认，点行开的就是这份 md 的笔记本
            fileName: fileNameOf(p.basePath),
            ...(p.overridden ? { overridden: true } : {}),
            ...(p.overriddenBy ? { overriddenBy: p.overriddenBy } : {}),
            ...(p.objectId ? { objectId: p.objectId } : {}),
            ...(p.disableable ? { disableable: true } : {}),
            ...(p.disabled ? { disabled: true } : {})
          })),
          invalid
        }
      },
      open: openNote,
      openBuiltin: (policy) =>
        openNoteWith(() =>
          window.api.policy.openBuiltinNote({ name: policy.name, title: policy.displayName })
        ),
      create: async () => {
        const taken = (await window.api.policy.list()).map((p) => p.name)
        await createAndOpen(newPolicyTemplate(t, uniqueName('my-policy', taken)))
      },
      createOverride: async (policy) => {
        const r = await window.api.policy.getSource({ name: policy.name, source: 'builtin' })
        if ('error' in r) return
        await createAndOpen(r.text)
      },
      openFolder: () => window.api.policy.openFolder(),
      delete: (policy) =>
        setConfirmingPolicyDelete({
          name: policy.name,
          displayName: policy.displayName,
          fileName: policy.fileName
        }),
      deleteFile: (fileName) => setConfirmingPolicyDelete({ fileName }),
      // 内置安全策略的停用开关（ShuviX 扩展元数据，按内置 id 认）；写完主进程广播 policy.changed，分组重扫
      setEnabled: (policy, enabled) =>
        policy.objectId
          ? window.api.mdMeta.setEnabled({ objectId: policy.objectId, enabled })
          : undefined
    }
  }, [setActiveSessionId, t])

  /**
   * 确认删除策略：按名删的是生效的那份（删掉后同名内置自动恢复生效），按文件名删的是非法的 /
   * 同名里被遮蔽的那份。删掉的正是主区开着的那份文件的笔记本时顺手离开它 —— 留着接着打字，
   * 自动保存会把刚删掉的文件写回来。
   */
  const handlePolicyDelete = async (
    target: { name: string; fileName: string } | { fileName: string }
  ): Promise<void> => {
    setConfirmingPolicyDelete(null)
    const r =
      'name' in target
        ? await window.api.policy.delete({ name: target.name })
        : await window.api.policy.deleteByFile({ fileName: target.fileName })
    if (!r.success) return
    const { sessions, activeSessionId } = useChatStore.getState()
    const active = sessions.find((s) => s.id === activeSessionId)
    if (
      active?.projectId === REGISTRY_NOTE_PROJECT_IDS.policy &&
      active.settings.notebookPath === target.fileName
    ) {
      setActiveSessionId(null)
    }
  }

  /**
   * Hooks 分组能力注入 —— 清单 = 一次同名裁决的全部份数（`hook.list`）+ 无法解析的文件。
   * 与策略组同一条接线：用户 hook 点一行 / 新建 / 覆盖副本都落在那份文件的笔记本会话
   * （隐藏项目 `__hooks__`）；内置 hook 点行开**随包发布那份 md 的只读笔记本**
   * （载体 `__hooks_builtin__`，main 侧按名挑当前语言那一版）。删除先弹确认框（见 overlays），
   * 真删掉后 `hook.changed` 让分组重扫。引用必须稳定（useMemo）：分组以 adapter 为扫描依赖。
   */
  const hookGroupAdapter = useMemo<HookGroupAdapter>(() => {
    /** 打开一份 hook md 的笔记本会话并选中它（用户与内置只差 main 侧那一步怎么找文件） */
    const openNoteWith = async (open: () => Promise<{ id: string }>): Promise<void> => {
      let session: { id: string }
      try {
        session = await open()
      } catch {
        return // 文件已不在（清单过期）—— hook.changed / 聚焦重扫会把这一行拿掉
      }
      useChatStore.getState().setSessions(await getChatApi().session.list())
      setActiveSessionId(session.id)
    }
    const openNote = (fileName: string, title?: string): Promise<void> =>
      openNoteWith(() => window.api.hook.openNote({ fileName, title }))
    /** 落一份新的用户 hook 并打开它：create 只回名字，文件名回查列表（派生时可能加了后缀） */
    const createAndOpen = async (text: string): Promise<void> => {
      const r = await window.api.hook.create({ text })
      if (!r.success || !r.name) return
      const hit = (await window.api.hook.list()).find(
        (h) => h.source === 'user' && h.name === r.name
      )
      if (hit) await openNote(fileNameOf(hit.basePath), hit.displayName)
    }
    return {
      list: async () => {
        const [list, invalid] = await Promise.all([
          window.api.hook.list(),
          window.api.hook.listInvalid()
        ])
        return {
          hooks: list.map((h) => ({
            name: h.name,
            displayName: h.displayName || h.name,
            description: h.description,
            source: h.source,
            // 两种 hook 的 basePath 都是真实文件：用户的在 ~/.shuvix/hooks，内置的在应用包里
            // （运行时按语言挑中的那一份）—— 行按文件名认，点行开的就是这份 md 的笔记本
            fileName: fileNameOf(h.basePath),
            ...(h.overridden ? { overridden: true } : {}),
            ...(h.overriddenBy ? { overriddenBy: h.overriddenBy } : {}),
            ...(h.objectId ? { objectId: h.objectId } : {}),
            ...(h.disableable ? { disableable: true } : {}),
            ...(h.disabled ? { disabled: true } : {})
          })),
          invalid
        }
      },
      open: openNote,
      openBuiltin: (hook) =>
        openNoteWith(() =>
          window.api.hook.openBuiltinNote({ name: hook.name, title: hook.displayName })
        ),
      create: async () => {
        const taken = (await window.api.hook.list()).map((h) => h.name)
        await createAndOpen(newHookTemplate(t, uniqueName('my-hook', taken)))
      },
      createOverride: async (hook) => {
        const r = await window.api.hook.getSource({ name: hook.name, source: 'builtin' })
        if ('error' in r) return
        await createAndOpen(r.text)
      },
      openFolder: () => window.api.hook.openFolder(),
      delete: (hook) =>
        setConfirmingHookDelete({
          name: hook.name,
          displayName: hook.displayName,
          fileName: hook.fileName
        }),
      deleteFile: (fileName) => setConfirmingHookDelete({ fileName }),
      // 内置 hook 的停用开关（同上；停掉 auto-review，审批请求就不经审查员、直接落到人手上）
      setEnabled: (hook, enabled) =>
        hook.objectId
          ? window.api.mdMeta.setEnabled({ objectId: hook.objectId, enabled })
          : undefined
    }
  }, [setActiveSessionId, t])

  /**
   * 确认删除 hook：按名删的是生效的那份（删掉后同名内置自动恢复生效），按文件名删的是非法的 /
   * 同名里被遮蔽的那份。删掉的正是主区开着的那份文件的笔记本时顺手离开它 —— 留着接着打字，
   * 自动保存会把刚删掉的文件写回来。
   */
  const handleHookDelete = async (
    target: { name: string; fileName: string } | { fileName: string }
  ): Promise<void> => {
    setConfirmingHookDelete(null)
    const r =
      'name' in target
        ? await window.api.hook.delete({ name: target.name })
        : await window.api.hook.deleteByFile({ fileName: target.fileName })
    if (!r.success) return
    const { sessions, activeSessionId } = useChatStore.getState()
    const active = sessions.find((s) => s.id === activeSessionId)
    if (
      active?.projectId === REGISTRY_NOTE_PROJECT_IDS.hook &&
      active.settings.notebookPath === target.fileName
    ) {
      setActiveSessionId(null)
    }
  }

  /**
   * 技能分组能力注入 —— 清单按**展示顺序**重排：内置置顶 → 共用目录（~/.claude/skills、
   * ~/.agents/skills）→ 用户添加的外部目录 → 默认目录
   * （分组组件按 `isDefault` 决定「画不画那行文件夹」，默认目录的技能平铺在最后）。项目级技能
   * 刻意不列：它随当前会话的项目变，而这一组是全局的，混在一起就看不出「当前生不生效」。
   * 点一行开的是那个技能 `SKILL.md` 的笔记本（main 侧按技能标识找文件、去重会话）；
   * 开关 / 增删目录 / 删除技能落回 window.api.skill.*，写完由 `skill.changed` 让本组重扫。
   * 引用必须稳定（useMemo）：分组以 adapter 为扫描依赖。
   */
  const skillGroupAdapter = useMemo<SkillGroupAdapter>(
    () => ({
      list: async () => {
        const groups = await window.api.skill.listGrouped()
        const toFolder = (g: (typeof groups)[number]): SkillGroupFolder => ({
          dirName: g.dirName,
          dirPath: g.dirPath,
          isDefault: g.isDefault,
          isBuiltin: g.dirName === 'builtin',
          isShared: g.isShared,
          label: g.label,
          isEnabled: g.isEnabled,
          skills: g.skills.map((skill) => ({
            name: skill.name,
            // 外部技能的标识带目录前缀，行上只显示技能自己的名字
            displayName: skill.name.includes(':')
              ? skill.name.slice(skill.name.indexOf(':') + 1)
              : skill.name,
            // 磁盘目录名取自 basePath —— 技能的 name 来自 SKILL.md 的 frontmatter，两者不一定相等
            dirEntry: skill.basePath.split(/[\\/]/).filter(Boolean).pop() ?? skill.name,
            description: skill.description,
            isEnabled: skill.isEnabled
          }))
        })
        const builtin = groups.filter((g) => g.dirName === 'builtin').map(toFolder)
        const shared = groups.filter((g) => g.isShared).map(toFolder)
        const external = groups
          .filter(
            (g) => !g.isDefault && !g.isShared && g.dirName !== 'builtin' && g.dirName !== 'project'
          )
          .map(toFolder)
        const def = groups.filter((g) => g.isDefault).map(toFolder)
        return [...builtin, ...shared, ...external, ...def]
      },
      open: async (skill) => {
        let session: { id: string }
        try {
          session = await window.api.skill.openNote({ name: skill.name, title: skill.displayName })
        } catch {
          return // 技能目录已不在（清单过期）—— skill.changed / 聚焦重扫会把这一行拿掉
        }
        useChatStore.getState().setSessions(await getChatApi().session.list())
        setActiveSessionId(session.id)
      },
      setSkillEnabled: (skill, isEnabled) =>
        window.api.skill.update({ name: skill.name, isEnabled }),
      setFolderEnabled: (folder, isEnabled) =>
        window.api.skill.setGroupEnabled({ dirName: folder.dirName, isEnabled }),
      addFolder: async () => {
        // 两步：先让 OS 选目录，再给它取名（名字会成为组内技能标识的前缀，不能重名）
        const picked = await window.api.skill.pickExternalDir()
        if (picked.success && picked.path) setNamingSkillDir(picked.path)
      },
      removeFolder: (folder) => setConfirmingSkill({ kind: 'dir', dirName: folder.dirName }),
      deleteSkill: (skill) => setConfirmingSkill({ kind: 'skill', name: skill.name }),
      openFolder: (folder) => window.api.app.openFolder(folder.dirPath)
    }),
    [setActiveSessionId]
  )

  /**
   * 确认删除技能 / 移除外部目录。删掉的正是主区开着的那份笔记时顺手离开它 —— 留着接着打字，
   * 自动保存会把刚删掉的文件写回来（移除目录时 main 侧会把那一组笔记会话一并清掉）。
   */
  const handleSkillConfirm = async (
    target: { kind: 'skill'; name: string } | { kind: 'dir'; dirName: string }
  ): Promise<void> => {
    setConfirmingSkill(null)
    if (target.kind === 'skill') await window.api.skill.deleteDefault(target.name)
    else await window.api.skill.removeExternalDir(target.dirName)
    const { sessions, activeSessionId } = useChatStore.getState()
    const active = sessions.find((s) => s.id === activeSessionId)
    if (isSkillProjectId(active?.projectId)) {
      useChatStore.getState().setSessions(await getChatApi().session.list())
      const stillThere = (await getChatApi().session.list()).some((s) => s.id === activeSessionId)
      if (!stillThere || target.kind === 'skill') setActiveSessionId(null)
    }
  }

  /**
   * 知识库分组能力注入 —— 清单（只读），打开一条即打开 / 复用绑定它的笔记本会话（main 侧去重），
   * 刷新列表并选中；三个「新建」交给 main（建目录 / 按标题派生文件名写条目）。
   * 引用必须稳定（useMemo）：分组以 adapter 为扫描依赖。
   */
  const knowledgeAdapter = useMemo<KnowledgeGroupAdapter>(
    () => ({
      list: () => window.api.knowledge.list(),
      listLibrarians: () => window.api.knowledge.listLibrarians(),
      // 管理员临时会话不在 session.list 里：直接按 sessionId 选中打开（ChatBody / useSessionView 按 id 订阅）
      openLibrarian: (sessionId: string) => {
        setActiveSessionId(sessionId)
      },
      openOrCreateLibrarian: async (bundle: string) => {
        const res = await window.api.knowledge.openOrCreateLibrarian({ bundle })
        if (res?.sessionId) setActiveSessionId(res.sessionId)
      },
      open: async (path, title) => {
        const session = await window.api.knowledge.openNote({ path, title })
        useChatStore.getState().setSessions(await getChatApi().session.list())
        setActiveSessionId(session.id)
      },
      openFolder: () => window.api.knowledge.openFolder(),
      revealFile: (path) => window.api.knowledge.revealFile({ path }),
      // 手动新建：宿主建目录 / 写条目并广播 knowledge.changed，分组自己重扫
      createBase: (name) => window.api.knowledge.createBase({ name }),
      createFolder: (dir, name) => window.api.knowledge.createFolder({ dir, name }),
      createEntry: (dir, title) => window.api.knowledge.createEntry({ dir, title })
    }),
    [setActiveSessionId]
  )

  const botsSection = useMemo<BotsSectionCaps>(
    () => ({ adapter: botGroupAdapter, pickFolderAsProject, archivedProjects }),
    [botGroupAdapter, archivedProjects]
  )

  // 资料库的两层导航：各层共用一个滚动容器 —— 往下钻一层回到顶上，退回来回到离开那一层时的位置
  const libraryScrollerRef = useRef<HTMLDivElement>(null)
  const libraryPositions = useRef(new Map<string, number>())
  const libraryScope = libraryDrill?.scope ?? null
  const lastLibraryScope = useRef<string | null>(libraryScope)
  useLayoutEffect(() => {
    const el = libraryScrollerRef.current
    const prev = lastLibraryScope.current
    lastLibraryScope.current = libraryScope
    if (!el || prev === libraryScope) return
    const depthOf = (scope: string | null): number =>
      scope === null ? 0 : scope.startsWith(LIBRARY_KNOWLEDGE_BASE_PREFIX) ? 2 : 1
    if (depthOf(libraryScope) > depthOf(prev)) {
      libraryPositions.current.delete(libraryScope ?? '')
      el.scrollTop = 0
    } else {
      el.scrollTop = libraryPositions.current.get(libraryScope ?? '') ?? 0
    }
  }, [libraryScope])

  // 资料库各组（桌面是侧栏的「资料库」视图，手机是底部的资料库标签）。跟踪项不在这里：它在收件箱里
  const groups = (
    <>
      <AgentGroup adapter={agentGroupAdapter} />
      <PolicyGroup adapter={policyGroupAdapter} />
      <HookGroup adapter={hookGroupAdapter} />
      <SkillGroup adapter={skillGroupAdapter} />
      <KnowledgeGroup adapter={knowledgeAdapter} />
    </>
  )

  const overlays = (
    <>
      {editingProjectId && (
        <ProjectEditDialog projectId={editingProjectId} onClose={() => setEditingProjectId(null)} />
      )}
      {configuringSessionId && (
        <SessionConfigDialog
          sessionId={configuringSessionId}
          onClose={() => setConfiguringSessionId(null)}
        />
      )}
      {deleteDialog}
      {forkError && (
        <ConfirmDialog
          title={t('chat.forkFailedTitle')}
          description={t(forkRefusalKey(forkError))}
          confirmText={t('common.close')}
          danger={false}
          onConfirm={clearForkError}
          onCancel={clearForkError}
        />
      )}
      {confirmingBotDelete && (
        <ConfirmDialog
          title={t('settings.botDeleteConfirmTitle')}
          description={t('settings.botDeleteFileConfirmDesc', {
            name: confirmingBotDelete.fileName
          })}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={() => void handleBotDelete(confirmingBotDelete)}
          onCancel={() => setConfirmingBotDelete(null)}
        />
      )}
      {confirmingBotSessionsDelete && (
        <ConfirmDialog
          title={t('sidebar.botDeleteSessionsTitle', { name: confirmingBotSessionsDelete.name })}
          description={t('sidebar.botDeleteSessionsDesc', {
            count: confirmingBotSessionsDelete.count
          })}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={() => void handleBotSessionsDelete(confirmingBotSessionsDelete)}
          onCancel={() => setConfirmingBotSessionsDelete(null)}
        />
      )}
      {confirmingSkill && (
        <ConfirmDialog
          title={
            confirmingSkill.kind === 'skill'
              ? t('settings.skillDeleteConfirm', { name: confirmingSkill.name })
              : t('settings.skillDirRemoveConfirm', { name: confirmingSkill.dirName })
          }
          confirmText={
            confirmingSkill.kind === 'skill' ? t('common.delete') : t('settings.skillDirRemove')
          }
          cancelText={t('common.cancel')}
          onConfirm={() => void handleSkillConfirm(confirmingSkill)}
          onCancel={() => setConfirmingSkill(null)}
        />
      )}
      {namingSkillDir && (
        <SkillDirDialog
          path={namingSkillDir}
          onSubmit={async (name) => {
            const r = await window.api.skill.addExternalDir({ name, path: namingSkillDir })
            return r.success ? null : (r.reason ?? 'Failed to add directory')
          }}
          onClose={() => setNamingSkillDir(null)}
        />
      )}
      {confirmingAgentDelete && (
        <ConfirmDialog
          title={t('tool.subAgentDeleteConfirmTitle')}
          description={
            'name' in confirmingAgentDelete
              ? t('tool.subAgentDeleteConfirmDesc', { name: confirmingAgentDelete.displayName })
              : t('tool.subAgentDeleteFileConfirmDesc', { name: confirmingAgentDelete.fileName })
          }
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={() => void handleAgentDelete(confirmingAgentDelete)}
          onCancel={() => setConfirmingAgentDelete(null)}
        />
      )}
      {confirmingPolicyDelete && (
        <ConfirmDialog
          title={t('settings.policyDeleteConfirmTitle')}
          description={
            'name' in confirmingPolicyDelete
              ? t('settings.policyDeleteConfirmDesc', { name: confirmingPolicyDelete.displayName })
              : t('settings.policyDeleteFileConfirmDesc', { name: confirmingPolicyDelete.fileName })
          }
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={() => void handlePolicyDelete(confirmingPolicyDelete)}
          onCancel={() => setConfirmingPolicyDelete(null)}
        />
      )}
      {confirmingHookDelete && (
        <ConfirmDialog
          title={t('settings.hookDeleteConfirmTitle')}
          description={
            'name' in confirmingHookDelete
              ? t('settings.hookDeleteConfirmDesc', { name: confirmingHookDelete.displayName })
              : t('settings.hookDeleteFileConfirmDesc', { name: confirmingHookDelete.fileName })
          }
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={() => void handleHookDelete(confirmingHookDelete)}
          onCancel={() => setConfirmingHookDelete(null)}
        />
      )}
    </>
  )

  // 手机布局的「资料库」页：只有那几组注册表（不画项目 / 会话、不画底部设置栏）
  if (mode === 'library') {
    // 两层导航：顶层两张分组卡片（智能体 / 技能 / 知识库，安全策略 / Hooks）；进了某一组，那一组画自己的那一页、
    // 别的组什么都不画。两种情形同一副外壳（只换卡片的 class）：各组不重挂，扫到的清单不丢
    const top = libraryDrill ? libraryDrill.scope === null : false
    return (
      <div
        ref={libraryScrollerRef}
        // 位置在滚动时记（等到换页那一刻再读，短的那一页已经把它压回去了）
        onScroll={(e) =>
          libraryPositions.current.set(lastLibraryScope.current ?? '', e.currentTarget.scrollTop)
        }
        className="h-full overflow-y-auto px-3 pb-4"
        data-mobile-list=""
        data-sidebar-density="touch"
      >
        {libraryDrill ? (
          <>
            <div data-library-card="" className={top ? 'sb-card' : undefined}>
              <AgentGroup adapter={agentGroupAdapter} drill={libraryDrill} />
              <SkillGroup adapter={skillGroupAdapter} drill={libraryDrill} />
              <KnowledgeGroup adapter={knowledgeAdapter} drill={libraryDrill} />
            </div>
            <div
              data-library-card=""
              className={top ? 'sb-card' : undefined}
              style={top ? { marginTop: 'var(--sb-section-space)' } : undefined}
            >
              <PolicyGroup adapter={policyGroupAdapter} drill={libraryDrill} />
              <HookGroup adapter={hookGroupAdapter} drill={libraryDrill} />
            </div>
          </>
        ) : (
          groups
        )}
        {overlays}
      </div>
    )
  }

  return (
    <SharedSidebar
      caps={full ? { windowDrag: true, pin: true } : {}}
      hideFooter={!full}
      density={full ? 'regular' : 'touch'}
      bots={botsSection}
      projectKnowledge={knowledgeAdapter}
      runtimeEnvironments={sidebarRuntimeEnvs}
      projects={projects}
      pinnedSessionIds={pinnedSessionIds}
      onOpenFolder={handleOpenFolder}
      onOpenSettings={() => void getChatApi().app.openSettings()}
      onSelectSession={handleSelectSession}
      onDeleteSession={handleDelete}
      onConfigureSession={setConfiguringSessionId}
      onForkSession={(id) => void forkSession(id)}
      onEditProject={onEditProject ?? setEditingProjectId}
      footerActions={
        // 设置行右侧：有更新时的提示（点开设置的「关于」页）
        hasUpdate ? (
          <button
            onClick={() => void getChatApi().app.openSettings('about')}
            className="flex-shrink-0 p-1.5 rounded-md text-accent/80 hover:bg-accent/10 hover:text-accent transition-colors"
            title={
              updateEvent?.type === 'ready'
                ? t('sidebar.updateReady')
                : t('sidebar.updateAvailable')
            }
            aria-label={
              updateEvent?.type === 'ready'
                ? t('sidebar.updateReady')
                : t('sidebar.updateAvailable')
            }
            data-sidebar-update
          >
            <ArrowUpCircle size={14} />
          </button>
        ) : undefined
      }
      header={
        full ? (
          <SidebarViewSwitch
            value={view}
            onChange={setView}
            inboxAlert={waiting.length > 0}
            inboxCount={waiting.length + unread.length}
          />
        ) : undefined
      }
      hideList={full && view !== 'sessions'}
      extraViews={
        full ? (
          <SidebarExtraViews
            view={view}
            library={groups}
            onSelectSession={handleSelectSession}
            chatVisible={chatVisible}
          />
        ) : undefined
      }
      drill={full ? undefined : drill}
      overlays={overlays}
    />
  )
}
