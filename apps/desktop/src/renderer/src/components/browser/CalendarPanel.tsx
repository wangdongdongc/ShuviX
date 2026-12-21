import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  copyToClipboard,
  forkRefusalKey,
  getChatApi,
  getHostApi,
  isSubSession,
  useAppEvent,
  useChatStore,
  useSessionFork,
  type Session
} from '@shuvix/chat-ui'
import {
  CalendarView,
  DayReportHeader,
  ProjectSessionGroups,
  type BotsSectionCaps,
  SessionConfigDialog,
  useFocusDim,
  useProjects,
  useSessionDelete
} from '@shuvix/app-shell'
import {
  DAILY_PROJECT_ID,
  dailyFileName,
  linkText,
  localDayKey as dayKey,
  sessionLink
} from '@shuvix/chat-protocol/dailyNotes'
import { useSidebarStore } from '../../stores/sidebarStore'
import { usePinChatStore } from '../../stores/pinChatStore'
import { ConfirmDialog } from '../common/ConfirmDialog'
import { ProjectEditDialog } from '../sidebar/ProjectEditDialog'
import {
  archiveBot,
  createBot,
  newBotSession,
  openBotNote,
  pickFolderAsProject
} from '../sidebar/botGroupActions'

function daysToDates(days: string[]): Date[] {
  const arr: Date[] = []
  for (const key of days) {
    const [y, m, d] = key.split('-').map(Number)
    arr.push(new Date(y, m - 1, d))
  }
  return arr
}

/** 计算当前月历 + 选中日所在周（周一至周日）覆盖到的所有 (year, month) 去重列表，保证跨月周的圆点不缺失 */
function visibleMonthsFor(month: Date, selected: Date): Array<{ year: number; month: number }> {
  const map = new Map<string, { year: number; month: number }>()
  const add = (d: Date): void => {
    const year = d.getFullYear()
    const m = d.getMonth() + 1
    map.set(`${year}-${m}`, { year, month: m })
  }
  add(month)
  const base = new Date(selected.getFullYear(), selected.getMonth(), selected.getDate())
  const offset = (base.getDay() + 6) % 7
  add(new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset))
  add(new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset + 6))
  return [...map.values()]
}

/**
 * 日历面板 —— Right panel 的 Calendar tab 内容。月历圆点与当日列表来自
 * session_day_prompts（IPC `calendar.*`），不再按 lastActiveAt 单日落点。
 * 列表上方是那一天的日报（`~/.shuvix/daily/<日期>.md`，见 main services/dailyNotes）：写了的日子
 * 在月历上多一个点；点开就是那份日报的笔记本，与当天的会话列表并排对照着写（会话行菜单的「复制链接」给一条
 * 指向那天那条会话的链接，贴进去就能点回去）。
 */
export interface CalendarPanelProps {
  /** 用户从日历里打开了一个会话（同一个再点一次也算）—— 手机布局据此推入对话页；桌面不传 */
  onOpenSession?: (sessionId: string) => void
  /**
   * 手机布局：日历默认折叠为当前周单行条（可点月份标题展开完整月历、无周数一列）；当天的日报是一张卡片；
   * 会话列表沿用与桌面一致的按项目 / Bot / 聊天分组展示。缺省 = 桌面右侧面板那一副
   */
  mobile?: boolean
  /**
   * 「项目配置」换一种开法（如手机整屏推入）；缺省 = 桌面那个居中的对话框
   */
  onEditProject?: (projectId: string) => void
}

export function CalendarPanel({
  onOpenSession,
  mobile = false,
  onEditProject
}: CalendarPanelProps = {}): React.JSX.Element {
  const { t } = useTranslation()
  const { projects, archivedProjects } = useProjects()
  const width = useSidebarStore((s) => s.width)
  const pinnedSessionIds = usePinChatStore((s) => s.pinnedSessionIds)
  const setActiveSessionId = useChatStore((s) => s.setActiveSessionId)
  const requestScrollToMessage = useChatStore((s) => s.requestScrollToMessage)
  const { requestDelete: handleDelete, deleteDialog } = useSessionDelete()
  // 专注模式：月历、日期行、日报行跟会话列表一起淡（会话行由 ProjectSessionGroups 自己淡）；手机没有专注模式
  const { dim: focusDim } = useFocusDim()
  const dim = focusDim && !mobile
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null)
  const [configuringSessionId, setConfiguringSessionId] = useState<string | null>(null)
  const openSession = useCallback(
    (id: string): void => {
      setActiveSessionId(id)
      onOpenSession?.(id)
    },
    [setActiveSessionId, onOpenSession]
  )
  const { forkSession, forkError, clearForkError } = useSessionFork(openSession)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState<Date>(() => new Date())
  const [month, setMonth] = useState<Date>(() => new Date())
  const [daysWithSessions, setDaysWithSessions] = useState<Date[]>([])
  const [daySessions, setDaySessions] = useState<Session[]>([])
  const [daysWithReports, setDaysWithReports] = useState<Date[]>([])
  // 记下查的是哪一天：换了日子、新的还没回来时不显示上一天的日报；同一天重拉期间照旧显示（打字时不闪）
  const [loadedReport, setLoadedReport] = useState<{
    day: string
    report: { excerpt: string; path: string } | null
  } | null>(null)
  // 日报的重拉单独计数：笔记本自动保存每停手一次就来一个 daily.changed，不该连带重查会话索引
  const [reportTick, setReportTick] = useState(0)
  useAppEvent('daily.changed', () => setReportTick((n) => n + 1))
  const activeSession = useChatStore((s) => s.sessions.find((x) => x.id === s.activeSessionId))
  // 根会话一轮开跑（agent_start，PIN-06：当天那一行在受理 / 落位时就写了，早于生命周期信号）或列表
  // 成员变化后再拉；发消息时的乐观 touchSessionActive 太早。派生 agent 的开跑不算
  const [refreshTick, setRefreshTick] = useState(0)
  useAppEvent('session.listChanged', () => setRefreshTick((n) => n + 1))
  useEffect(() => {
    return getChatApi().agent.onEvent((event) => {
      if (event.type === 'agent_start' && !isSubSession(event.sessionId)) {
        setRefreshTick((n) => n + 1)
      }
    })
  }, [])

  useEffect(() => {
    const api = getHostApi()?.calendar
    if (!api) return
    let cancelled = false
    const months = mobile
      ? visibleMonthsFor(month, selected)
      : [{ year: month.getFullYear(), month: month.getMonth() + 1 }]
    const day = dayKey(selected)
    void Promise.all([
      Promise.all(months.map((q) => api.daysInMonth(q).catch(() => []))),
      api.sessionsOnDay({ day })
    ]).then(([monthDayLists, list]) => {
      if (cancelled) return
      const uniqueDays = [...new Set(monthDayLists.flat())]
      setDaysWithSessions(daysToDates(uniqueDays))
      setDaySessions(list)
    })
    return () => {
      cancelled = true
    }
  }, [month, selected, refreshTick, mobile])

  useEffect(() => {
    const api = getHostApi()?.calendar
    if (!api) return
    let cancelled = false
    const months = mobile
      ? visibleMonthsFor(month, selected)
      : [{ year: month.getFullYear(), month: month.getMonth() + 1 }]
    const day = dayKey(selected)
    void Promise.all([
      Promise.all(months.map((q) => api.reportDaysInMonth(q).catch(() => []))),
      api.reportOnDay({ day })
    ]).then(([monthReportLists, onDay]) => {
      if (cancelled) return
      const uniqueDays = [...new Set(monthReportLists.flat())]
      setDaysWithReports(daysToDates(uniqueDays))
      setLoadedReport({ day, report: onDay })
    })
    return () => {
      cancelled = true
    }
  }, [month, selected, reportTick, mobile])

  const selectedDay = dayKey(selected)
  const writable = selectedDay <= dayKey(new Date())
  const report = loadedReport?.day === selectedDay ? loadedReport.report : undefined
  const reportActive =
    activeSession?.projectId === DAILY_PROJECT_ID &&
    activeSession.settings.notebookPath === dailyFileName(selectedDay)

  const handleOpenReport = async (): Promise<void> => {
    const api = getHostApi()?.calendar
    if (!api) return
    let session: { id: string }
    try {
      session = await api.openReport({ day: selectedDay })
    } catch {
      return // 跨过午夜后点的「今天」已成了明天之类 —— 主进程拒了就什么都不做，日历下一次重拉会对上
    }
    useChatStore.getState().setSessions(await getChatApi().session.list())
    setActiveSessionId(session.id)
    onOpenSession?.(session.id)
  }

  // 删日报（确认已在 DayReportHeader 里弹过）：主进程删文件 + 它的笔记本会话；日报行与月历的点随 daily.changed
  // 重拉。会话那一条得自己从列表里拿掉 —— 主区正开着它时，removeSession 才会把主区清空
  const handleDeleteReport = async (): Promise<void> => {
    const api = getHostApi()?.calendar
    if (!api) return
    try {
      const { sessionId } = await api.deleteReport({ day: selectedDay })
      if (sessionId) useChatStore.getState().removeSession(sessionId)
    } catch {
      // 文件删不掉（权限之类）—— 日报行还在，用户看得见没删成
    }
  }

  // 会话行菜单的「复制链接」：指向这条会话的 Markdown 链接，带上它在选中那一天的第一条用户消息（打开就落在那天）
  // —— 贴进日报、笔记还是别处由用户定。那天的消息查不到（会话刚被删之类）就只链会话本身
  const handleCopyLink = async (sessionId: string): Promise<void> => {
    const session =
      useChatStore.getState().sessions.find((s) => s.id === sessionId) ??
      daySessions.find((s) => s.id === sessionId)
    let entryId: string | null = null
    try {
      entryId =
        (await getHostApi()?.calendar?.firstEntryOnDay({ sessionId, day: selectedDay })) ?? null
    } catch {
      // 照样复制，只是不带那一天
    }
    const title = linkText(session?.title ?? '') || t('sidebar.untitledSession')
    copyToClipboard(`[${title}](${sessionLink(sessionId, entryId)})`)
  }

  /**
   * 当天的 bot 会话与侧栏同一个口径：收在各自的 bot 名下（2026-10-31）。bot 组头的 ⋮ 与「+」与侧栏是同一套动作
   * （新对话 / 编辑 bot / 归档）；被遮蔽 / 解析不过的文件与找不到文件的那几组日历里不画，删文件 / 删会话用不到
   */
  const botsSection = useMemo<BotsSectionCaps>(() => {
    const select = (id: string | null): void => {
      setActiveSessionId(id)
      if (id) onOpenSession?.(id)
    }
    return {
      adapter: {
        list: () => window.api.bot.list(),
        open: (fileName, title) => openBotNote(fileName, title, select),
        create: () => createBot(select),
        openFolder: () => window.api.bot.openFolder(),
        newSession: (name, location) => newBotSession(name, location, select),
        archive: (bot) => archiveBot(bot, select),
        deleteFile: () => undefined
      },
      pickFolderAsProject,
      archivedProjects
    }
  }, [setActiveSessionId, onOpenSession, archivedProjects])

  const handleSelect = useCallback(
    (id: string): void => {
      setActiveSessionId(id)
      onOpenSession?.(id)
      if (pinnedSessionIds.has(id)) void window.api.pinChat.focus(id)
      const api = getHostApi()?.calendar
      if (!api) return
      const day = dayKey(selected)
      // 选中的这天就是这条会话最后活跃的一天（通常是今天，会话也许还在跑）：点它是要接着看、接着聊，照常落在
      // 最新内容上 —— 跳到这天的第一条消息就等于跳回一条今天才开的会话的开头。只有更早的一天（之后还有内容）
      // 才跳到那天的第一条消息
      const session = daySessions.find((s) => s.id === id)
      if (session && dayKey(new Date(session.lastActiveAt)) === day) return
      void api.firstEntryOnDay({ sessionId: id, day }).then((entryId) => {
        if (entryId) requestScrollToMessage(id, entryId)
      })
    },
    [
      daySessions,
      pinnedSessionIds,
      requestScrollToMessage,
      selected,
      setActiveSessionId,
      onOpenSession
    ]
  )

  const handleNewChat = async (projectId: string | null): Promise<void> => {
    const session = await getChatApi().session.create({ projectId: projectId ?? null })
    useChatStore.getState().setSessions(await getChatApi().session.list())
    setActiveSessionId(session.id)
    onOpenSession?.(session.id)
  }

  return (
    <div
      data-calendar-panel={mobile ? 'mobile' : ''}
      // 桌面上它在左侧栏里（侧栏的一种视图），底色跟侧栏走；手机上是会话页里的一页，用页面的底色
      className={`flex flex-col h-full overflow-hidden ${mobile ? 'bg-bg-primary' : ''}`}
    >
      <div className={`flex-1 overflow-y-auto py-1 no-scrollbar ${mobile ? 'px-3' : 'pl-2 pr-2'}`}>
        <CalendarView
          width={width}
          daysWithSessions={daysWithSessions}
          daysWithReports={daysWithReports}
          dayHeader={
            <DayReportHeader
              day={selected}
              report={report}
              writable={writable}
              active={reportActive}
              onOpen={() => void handleOpenReport()}
              onRevealFile={(path) => void getHostApi()?.app.revealPath(path)}
              onDelete={() => void handleDeleteReport()}
              card={mobile}
              dim={dim}
            />
          }
          daySessions={daySessions}
          selected={selected}
          onSelect={setSelected}
          month={month}
          onMonthChange={setMonth}
          hideWeekNumber={mobile}
          collapsible={mobile}
          dim={dim}
          renderGroupedSessionsForDay={(list: Session[]) => (
            <ProjectSessionGroups
              projects={projects}
              sessionsOverride={list}
              hideEmptyGroups
              collapsed={collapsed}
              onToggleGroup={(key) =>
                setCollapsed((prev) => {
                  const next = new Set(prev)
                  if (next.has(key)) next.delete(key)
                  else next.add(key)
                  return next
                })
              }
              onNewChat={(pid) => void handleNewChat(pid)}
              onSelect={handleSelect}
              onDelete={handleDelete}
              onEditProject={onEditProject ?? setEditingProjectId}
              onConfigureSession={setConfiguringSessionId}
              onForkSession={(id) => void forkSession(id)}
              onCopyLink={(id) => void handleCopyLink(id)}
              bots={botsSection}
              caps={{ pin: true }}
              pinnedSessionIds={pinnedSessionIds}
            />
          )}
        />
      </div>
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
    </div>
  )
}
