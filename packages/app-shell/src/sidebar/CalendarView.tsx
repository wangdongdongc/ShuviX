import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DayPicker, useDayPicker } from 'react-day-picker'
import { zhCN, enUS } from 'react-day-picker/locale'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react'
import type { Session } from '@shuvix/chat-ui'
import './calendar.css'

/** 本地日期键 `YYYY-MM-DD`（与 react-day-picker 的 data-day 格式一致） */
function dateKey(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 返回包含 `anchor` 的一整周 7 天（周一为每周第一天，与 DayPicker `weekStartsOn={1}` 对齐） */
export function weekDaysOf(anchor: Date): Date[] {
  const base = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate())
  const offset = (base.getDay() + 6) % 7 // Mon=0 .. Sun=6
  const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset)
  return Array.from(
    { length: 7 },
    (_, i) => new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i)
  )
}

function formatMonthCaption(date: Date, lang: string): string {
  if (lang.startsWith('zh')) {
    return `${date.getFullYear()}年${date.getMonth() + 1}月`
  }
  if (lang.startsWith('ja')) {
    return `${date.getFullYear()}年${date.getMonth() + 1}月`
  }
  return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(date)
}

function weekdayLabels(lang: string): string[] {
  if (lang.startsWith('zh')) return ['一', '二', '三', '四', '五', '六', '日']
  if (lang.startsWith('ja')) return ['月', '火', '水', '木', '金', '土', '日']
  return ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
}

export interface CalendarViewProps {
  /** 渲染当日会话（按项目-会话树形分组，由宿主提供，复用 ProjectSessionGroups） */
  renderGroupedSessionsForDay: (sessions: Session[]) => React.ReactNode
  /** 侧栏当前宽度（决定是否显示周序号 + 日格尺寸/占位高度估算）；由宿主侧栏 store 注入 */
  width: number
  /** 是否正在拖动侧栏：拖动期间不渲染 DayPicker，避免重 layout 卡顿（缺省 false） */
  isResizing?: boolean
  /** 有过会话的日期（圆点）—— 来自 session_day_prompts */
  daysWithSessions: Date[]
  /** 写了日报的日期（第二个点，与会话点并排）—— 来自 ~/.shuvix/daily；宿主没有日报能力时缺省 */
  daysWithReports?: Date[]
  /** 当天列表之上的一块（日期 + 那天的日报，见 DayReportHeader）；缺省不渲染 */
  dayHeader?: React.ReactNode
  /** 选中日的会话列表 */
  daySessions: Session[]
  selected: Date
  onSelect: (date: Date) => void
  month: Date
  onMonthChange: (month: Date) => void
  /** 不画左边的周数一列（手机布局：宽度让给日期）；缺省按宽度定 */
  hideWeekNumber?: boolean
  /**
   * 可折叠为单周条（手机布局）：默认只展示选中日所在的当前周（周一至周日），节省纵向空间；
   * 点击月份标题可展开完整月历，月历下方可再收起为周视图。缺省 false（桌面常驻月历）。
   */
  collapsible?: boolean
  /**
   * 专注模式淡化（宿主经 useFocusDim 算好传进来）：月历与「这天没有会话」那句一起淡，悬浮 / 键盘焦点在里面时恢复。
   * 当天的会话行由 ProjectSessionGroups 自己按选中会话淡化，日报行由 DayReportHeader 管；缺省不淡
   */
  dim?: boolean
}

const FADED = 'opacity-30 hover:opacity-100 focus-within:opacity-100'

/**
 * 日历视图 —— 按天浏览会话。月历 + 选中日的会话分组列表；宿主可在列表上方放一块那天的日报
 * （dayHeader），月历上写了日报的日子多一个点。
 * 会话数据由宿主注入：桌面走索引表（同一会话可出现在多个开口日）。
 */
export function CalendarView({
  renderGroupedSessionsForDay,
  width,
  isResizing = false,
  daysWithSessions,
  daysWithReports = [],
  dayHeader,
  daySessions,
  selected,
  onSelect,
  month,
  onMonthChange,
  hideWeekNumber = false,
  collapsible = false,
  dim = false
}: CalendarViewProps): React.JSX.Element {
  const { i18n, t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const weekMode = collapsible && !expanded
  const showWeekNumber = !hideWeekNumber && width >= 240

  // 拖动占位高度：chrome（caption/nav/weekday header 恒定）+ 6 行 × day cell（跟随 sidebar 宽度）
  // 公式与 calendar.css 中 --rdp-day-height: clamp(26px, 12cqw, 40px) 一致
  // 容器宽度 = sidebar 宽度 - 周围 padding（pl-2 pr-1 = 12px）
  const dayCellSize = Math.max(26, Math.min(40, (width - 12) * 0.12))
  const calendarBoxRef = useRef<HTMLDivElement>(null)
  const chromeHeightRef = useRef<number>(46)
  useLayoutEffect(() => {
    if (!isResizing && calendarBoxRef.current) {
      const total = calendarBoxRef.current.offsetHeight
      chromeHeightRef.current = total - dayCellSize * 6
    }
  })
  const placeholderHeight = Math.round(dayCellSize * 6 + chromeHeightRef.current)

  const locale = i18n.language.startsWith('zh') ? zhCN : enUS
  const sessionDaySet = useMemo(() => new Set(daysWithSessions.map(dateKey)), [daysWithSessions])
  const reportDaySet = useMemo(() => new Set(daysWithReports.map(dateKey)), [daysWithReports])
  const weekDays = useMemo(() => weekDaysOf(selected), [selected])
  const selectedKey = dateKey(selected)
  const todayKey = dateKey(new Date())

  const pickDate = (target: Date): void => {
    onSelect(target)
    if (target.getFullYear() !== month.getFullYear() || target.getMonth() !== month.getMonth()) {
      onMonthChange(target)
    }
  }

  const shiftWeek = (deltaDays: number): void => {
    const next = new Date(
      selected.getFullYear(),
      selected.getMonth(),
      selected.getDate() + deltaDays
    )
    pickDate(next)
  }

  // 自定义导航：‹ 今天 ›（横排）。闭包定义以访问外部 onSelect / onMonthChange
  const CustomNav = (): React.JSX.Element => {
    const { goToMonth, nextMonth, previousMonth } = useDayPicker()
    return (
      <nav className="rdp-nav flex items-center gap-1">
        <button
          type="button"
          aria-label="Previous month"
          disabled={!previousMonth}
          onClick={() => previousMonth && goToMonth(previousMonth)}
          className="rdp-button_previous"
        >
          <ChevronLeft size={12} />
        </button>
        <button
          type="button"
          onClick={() => {
            const today = new Date()
            onSelect(today)
            onMonthChange(today)
            goToMonth(today)
          }}
          className="px-1 text-[11px] text-text-tertiary hover:text-text-secondary transition-colors"
        >
          {t('sidebar.today')}
        </button>
        <button
          type="button"
          aria-label="Next month"
          disabled={!nextMonth}
          onClick={() => nextMonth && goToMonth(nextMonth)}
          className="rdp-button_next"
        >
          <ChevronRight size={12} />
        </button>
      </nav>
    )
  }

  return (
    <div className="flex flex-col h-full">
      <div
        ref={calendarBoxRef}
        data-calendar-grid=""
        data-calendar-view={weekMode ? 'week' : 'month'}
        className={`calendar-container pt-1 transition-opacity duration-200 ${dim ? FADED : ''}`}
      >
        {isResizing ? (
          // 拖动期间不渲染 DayPicker，避免重 layout 卡顿；占位高度跟随当前宽度实时估算
          <div style={{ height: placeholderHeight }} aria-hidden />
        ) : weekMode ? (
          <div className="w-full select-none">
            <div className="flex items-center justify-between px-1 pb-1.5">
              <button
                type="button"
                data-calendar-toggle=""
                aria-expanded={false}
                aria-label={t('sidebar.expandMonth')}
                onClick={() => setExpanded(true)}
                className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[16px] font-semibold text-text-primary active:bg-bg-hover transition-colors"
              >
                <span>{formatMonthCaption(selected, i18n.language)}</span>
                <ChevronDown size={15} className="text-text-tertiary" aria-hidden="true" />
              </button>
              <nav className="flex items-center gap-1">
                <button
                  type="button"
                  data-calendar-prev-week=""
                  aria-label={t('sidebar.prevWeek')}
                  onClick={() => shiftWeek(-7)}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-accent active:bg-bg-hover transition-colors"
                >
                  <ChevronLeft size={18} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const today = new Date()
                    onSelect(today)
                    onMonthChange(today)
                  }}
                  className="rounded-md px-1.5 py-1 text-[14px] text-accent active:bg-bg-hover transition-colors"
                >
                  {t('sidebar.today')}
                </button>
                <button
                  type="button"
                  data-calendar-next-week=""
                  aria-label={t('sidebar.nextWeek')}
                  onClick={() => shiftWeek(7)}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-accent active:bg-bg-hover transition-colors"
                >
                  <ChevronRight size={18} />
                </button>
              </nav>
            </div>
            <div className="grid grid-cols-7 text-center text-[12px] text-text-tertiary pb-1">
              {weekdayLabels(i18n.language).map((label) => (
                <div key={label} className="py-0.5">
                  {label}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 text-center">
              {weekDays.map((day) => {
                const key = dateKey(day)
                const isSelected = key === selectedKey
                const isToday = key === todayKey
                const hasSessions = sessionDaySet.has(key)
                const hasReport = reportDaySet.has(key)
                const isOutsideMonth =
                  day.getMonth() !== selected.getMonth() ||
                  day.getFullYear() !== selected.getFullYear()
                return (
                  <div
                    key={key}
                    data-day={key}
                    data-selected={isSelected ? 'true' : undefined}
                    className={`flex items-center justify-center h-10 ${
                      hasSessions ? 'rdp-has-sessions' : ''
                    } ${hasReport ? 'rdp-has-report' : ''}`}
                  >
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => pickDate(day)}
                      className={`relative flex h-9 w-9 items-center justify-center rounded-full text-[15px] tabular-nums transition-colors ${
                        isSelected
                          ? 'bg-accent text-white font-semibold'
                          : isToday
                            ? 'text-accent font-semibold active:bg-bg-hover'
                            : isOutsideMonth
                              ? 'text-text-tertiary opacity-50 active:bg-bg-hover'
                              : 'text-text-primary active:bg-bg-hover'
                      }`}
                    >
                      <span>{day.getDate()}</span>
                      {(hasSessions || hasReport) && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute bottom-[3px] left-1/2 -translate-x-1/2 flex items-center gap-[2px]"
                        >
                          {hasSessions && (
                            <span
                              className={`h-1 w-1 rounded-full ${
                                isSelected ? 'bg-white' : 'bg-text-tertiary'
                              }`}
                            />
                          )}
                          {hasReport && (
                            <span
                              className={`h-1 w-1 rounded-full ${
                                isSelected ? 'bg-white' : 'bg-success'
                              }`}
                            />
                          )}
                        </span>
                      )}
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        ) : (
          <div className="w-full flex flex-col items-center">
            <DayPicker
              mode="single"
              selected={selected}
              onSelect={(d) => d && onSelect(d)}
              month={month}
              onMonthChange={onMonthChange}
              showWeekNumber={showWeekNumber}
              weekStartsOn={1}
              locale={locale}
              modifiers={{ hasSessions: daysWithSessions, hasReport: daysWithReports }}
              modifiersClassNames={{
                hasSessions: 'rdp-has-sessions',
                hasReport: 'rdp-has-report'
              }}
              components={{ Nav: CustomNav }}
            />
            {collapsible && (
              <button
                type="button"
                data-calendar-toggle=""
                aria-expanded={true}
                aria-label={t('sidebar.collapseWeek')}
                onClick={() => {
                  setExpanded(false)
                  if (
                    month.getFullYear() !== selected.getFullYear() ||
                    month.getMonth() !== selected.getMonth()
                  ) {
                    onMonthChange(selected)
                  }
                }}
                className="mt-0.5 inline-flex items-center gap-1 rounded-full px-3 py-0.5 text-[12px] text-text-tertiary active:bg-bg-hover transition-colors"
              >
                <ChevronUp size={14} aria-hidden="true" />
                <span>{t('sidebar.collapseWeek')}</span>
              </button>
            )}
          </div>
        )}
      </div>
      <div className="flex-1 overflow-y-auto mt-2 pt-2 border-t border-border-secondary/30 no-scrollbar">
        {dayHeader}
        {daySessions.length === 0 ? (
          <div
            data-calendar-empty=""
            className={`px-3 py-6 text-center text-text-tertiary text-xs transition-opacity duration-200 ${dim ? FADED : ''}`}
          >
            {t('sidebar.noSessionsOnDay')}
          </div>
        ) : (
          renderGroupedSessionsForDay(daySessions)
        )}
      </div>
    </div>
  )
}
