// @vitest-environment jsdom
/**
 * 日历视图（CalendarView，jsdom）—— `hideWeekNumber`（手机布局的日历不画左边的周数一列）与它不该碰到的其余部分。
 *
 *   CV-1 缺省、宽 300：有周数一列（表头一格、每周一格，`data-week-numbers="true"`）
 *   CV-2 `hideWeekNumber`、宽 300：三样都没有；星期表头 7 格，第一周 7 格（CV-1 是 8 格）
 *   CV-3 桌面按宽度定的规则不变：239 没有，240 有
 *   CV-4 `hideWeekNumber: false` 与不传一样
 *   CV-5 `hideWeekNumber` + 宽 200：没有，不抛
 *   CV-6 其余不变：dayHeader 照画；当天没有会话 → 那句话、不调渲染函数；有 → 调一次、画它给的、没有那句话
 *   CV-7 圆点不变：有会话的日子 `rdp-has-sessions`，写了日报的日子 `rdp-has-report`
 *   CV-8 选日子：点一格 → onSelect(那天)；「今天」→ onSelect + onMonthChange(今天)
 *   CV-9 拖动侧栏时不画月历（带不带 `hideWeekNumber` 都一样）
 *
 * 专注模式淡化（`dim`；FADED = `opacity-30 hover:opacity-100 focus-within:opacity-100` 三个类一起在或一起不在）：
 *   CV-10 不传 dim、没有会话：月历格子 `[data-calendar-grid]` 与「这天没有会话」`[data-calendar-empty]` 都不淡
 *   CV-11 `dim: false`：同 CV-10
 *   CV-12 `dim: true`、没有会话：两样都淡
 *   CV-13 `dim: true`、有会话：月历淡；没有那句话；渲染函数给的节点与 dayHeader 自己及祖先（到滚动容器）都不带 opacity-30
 *   CV-14 `dim: true` 拖动侧栏：占位期间外层照淡；拖完月历回来，外层仍淡
 *   CV-15 dim true → false 重渲染：淡去掉
 *
 * `weekDaysOf` 纯函数：
 *   WD-1 普通周中（周三）：返回周一至周日共 7 天，顺序递增且时分秒归零
 *   WD-2 边界日（周一与周日）：输入周一与周日均返回同一周
 *   WD-3 跨月周（月初与月末）：均返回 2026-11-30 至 2026-12-06
 *   WD-4 跨年周：均返回 2025-12-29 至 2026-01-04
 *   WD-5 闰年 2 月跨月周：返回 2024-02-26 至 2024-03-03
 *
 * 可折叠周视图（`collapsible`）：
 *   CV-16 桌面默认（`collapsible` 缺省与 `false`）：月历视图，无折叠与切周按钮
 *   CV-17 `collapsible: true` 默认折叠为单周视图：7 个 `[data-day]`，标题带展开按钮
 *   CV-18 展开月历与收起回周视图
 *   CV-19 周视图上一周 / 下一周（同月内）：仅 `onSelect`
 *   CV-20 周视图上一周 / 下一周（跨月与跨年）：同步 `onSelect` 与 `onMonthChange`
 *   CV-21 周视图点击「今天」：`onSelect` 与 `onMonthChange` 均收到今天
 *   CV-22 周视图点击任意一天（同月 vs 跨月邻月日）
 *   CV-23 周视图圆点标记与选中态
 *   CV-24 周视图跨月日样式区分（`opacity-50`）
 *   CV-25 周视图与现有能力正交（`dayHeader`、`daySessions`、`isResizing`、`dim`）
 *   CV-26 周视图 i18n（en / zh / ja）
 *
 * 月历是真的 react-day-picker；`@shuvix/chat-ui` 这里只引了类型。i18n 走真 en/zh/ja 资源。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { Session } from '@shuvix/chat-ui'
import { CalendarView, weekDaysOf, type CalendarViewProps } from './CalendarView'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const MARCH_14 = new Date(2025, 2, 14)

let container: HTMLDivElement
let root: Root

function mount(props: Partial<CalendarViewProps> = {}): void {
  act(() =>
    root.render(
      createElement(CalendarView, {
        width: 300,
        selected: MARCH_14,
        month: MARCH_14,
        daysWithSessions: [],
        daySessions: [],
        renderGroupedSessionsForDay: () => null,
        onSelect: () => {},
        onMonthChange: () => {},
        ...props
      })
    )
  )
}

const picker = (): HTMLElement | null => container.querySelector<HTMLElement>('.rdp-root')
const weekHeader = (): NodeListOf<Element> =>
  container.querySelectorAll('th.rdp-week_number_header')
const weekCells = (): NodeListOf<Element> => container.querySelectorAll('.rdp-week_number')
const firstWeekCells = (): number => container.querySelector('tr.rdp-week')!.children.length
const dayCell = (key: string): HTMLElement =>
  container.querySelector<HTMLElement>(`td[data-day="${key}"]`)!

/** 周数一列在：表头一格、至少四周各一格、根上有标记、每周 8 格 */
function expectWeekNumbers(): void {
  expect(weekHeader()).toHaveLength(1)
  expect(weekCells().length).toBeGreaterThanOrEqual(4)
  expect(picker()!.getAttribute('data-week-numbers')).toBe('true')
  expect(firstWeekCells()).toBe(8)
}

/** 周数一列不在：三样都没有，星期表头 7 格、每周 7 格 */
function expectNoWeekNumbers(): void {
  expect(picker()).not.toBeNull()
  expect(weekHeader()).toHaveLength(0)
  expect(weekCells()).toHaveLength(0)
  expect(picker()!.getAttribute('data-week-numbers')).not.toBe('true')
  expect(container.querySelectorAll('th.rdp-weekday')).toHaveLength(7)
  expect(firstWeekCells()).toBe(7)
}

const FADED_CLASSES = ['opacity-30', 'hover:opacity-100', 'focus-within:opacity-100']

/** 三个淡化类：全在 → 'faded'，全不在 → 'none'，只在一部分 → 'partial'（不该出现） */
function fadeOf(el: Element): 'faded' | 'none' | 'partial' {
  const classes = el.className.split(/\s+/)
  const present = FADED_CLASSES.filter((c) => classes.includes(c)).length
  return present === FADED_CLASSES.length ? 'faded' : present === 0 ? 'none' : 'partial'
}

const grid = (): HTMLElement => container.querySelector<HTMLElement>('[data-calendar-grid]')!
const emptyHint = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-calendar-empty]')

/** el 自己与祖先（直到并包括滚动容器）都不带 opacity-30 */
function expectNoFadedAncestor(el: Element): void {
  let node: Element | null = el
  while (node && node !== container) {
    expect(node.className.split(/\s+/)).not.toContain('opacity-30')
    if (node.classList.contains('overflow-y-auto')) return
    node = node.parentElement
  }
  throw new Error('没走到滚动容器')
}

function session(id: string): Session {
  return {
    id,
    title: `Title ${id}`,
    projectId: null,
    parentId: null,
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    settings: {}
  } as unknown as Session
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: {
      en: { translation: en },
      zh: { translation: zh },
      ja: { translation: ja }
    },
    showSupportNotice: false
  })
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

describe('CalendarView 的周数一列（hideWeekNumber）', () => {
  it('CV-1 缺省、宽 300：有周数一列', () => {
    mount()
    expectWeekNumbers()
    expect(container.querySelectorAll('th.rdp-weekday')).toHaveLength(7)
  })

  it('CV-2 hideWeekNumber、宽 300：没有周数一列；星期 7 格、一周 7 格', () => {
    mount({ hideWeekNumber: true })
    expectNoWeekNumbers()
  })

  it('CV-3 桌面按宽度定的规则不变：239 没有，240 有', () => {
    mount({ width: 239 })
    expectNoWeekNumbers()
    mount({ width: 240 })
    expectWeekNumbers()
  })

  it('CV-4 hideWeekNumber: false 与不传一样', () => {
    mount({ hideWeekNumber: false })
    expectWeekNumbers()
  })

  it('CV-5 hideWeekNumber + 宽 200：没有，不抛', () => {
    expect(() => mount({ hideWeekNumber: true, width: 200 })).not.toThrow()
    expectNoWeekNumbers()
  })
})

describe('CalendarView 的其余部分不随 hideWeekNumber 变', () => {
  it.each([true, false])('CV-6 dayHeader 照画（hideWeekNumber=%s）', (hideWeekNumber) => {
    mount({
      hideWeekNumber,
      dayHeader: createElement('div', { 'data-test-day-header': '' }, 'header here')
    })
    expect(container.querySelector('[data-test-day-header]')!.textContent).toBe('header here')
  })

  it.each([true, false])(
    'CV-6 当天没有会话：那句话，不调渲染函数（hideWeekNumber=%s）',
    (hideWeekNumber) => {
      const render = vi.fn(() => null)
      mount({ hideWeekNumber, daySessions: [], renderGroupedSessionsForDay: render })
      expect(container.textContent).toContain(en.sidebar.noSessionsOnDay)
      expect(render).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'CV-6 当天有会话：调渲染函数、画它给的，没有那句话（hideWeekNumber=%s）',
    (hideWeekNumber) => {
      const list = [session('s1')]
      const render = vi.fn((sessions: Session[]) =>
        createElement('div', { 'data-test-list': '' }, sessions.map((s) => s.id).join(','))
      )
      mount({ hideWeekNumber, daySessions: list, renderGroupedSessionsForDay: render })
      expect(render).toHaveBeenCalled()
      for (const call of render.mock.calls) expect(call[0]).toBe(list)
      expect(container.querySelector('[data-test-list]')!.textContent).toBe('s1')
      expect(container.textContent).not.toContain(en.sidebar.noSessionsOnDay)
    }
  )

  it.each([true, false])('CV-7 圆点不变（hideWeekNumber=%s）', (hideWeekNumber) => {
    mount({
      hideWeekNumber,
      daysWithSessions: [new Date(2025, 2, 10)],
      daysWithReports: [new Date(2025, 2, 11)]
    })
    expect(dayCell('2025-03-10').classList.contains('rdp-has-sessions')).toBe(true)
    expect(dayCell('2025-03-10').classList.contains('rdp-has-report')).toBe(false)
    expect(dayCell('2025-03-11').classList.contains('rdp-has-report')).toBe(true)
    expect(dayCell('2025-03-11').classList.contains('rdp-has-sessions')).toBe(false)
    expect(dayCell('2025-03-12').classList.contains('rdp-has-sessions')).toBe(false)
    expect(dayCell('2025-03-12').classList.contains('rdp-has-report')).toBe(false)
  })

  it.each([true, false])('CV-8 点一格 → onSelect(那天)（hideWeekNumber=%s）', (hideWeekNumber) => {
    const onSelect = vi.fn<(date: Date) => void>()
    mount({ hideWeekNumber, onSelect })
    const button = dayCell('2025-03-10').querySelector('button')!
    act(() => button.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    const picked = onSelect.mock.calls[0][0]
    expect([picked.getFullYear(), picked.getMonth(), picked.getDate()]).toEqual([2025, 2, 10])
  })

  it.each([true, false])(
    'CV-8 「今天」→ onSelect 与 onMonthChange 都拿到今天（hideWeekNumber=%s）',
    (hideWeekNumber) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(2025, 5, 18, 15, 30, 0))
      const onSelect = vi.fn<(date: Date) => void>()
      const onMonthChange = vi.fn<(date: Date) => void>()
      mount({ hideWeekNumber, onSelect, onMonthChange })
      const today = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => (b.textContent ?? '').trim() === en.sidebar.today
      )!
      act(() => today.click())
      const ymd = (d: Date): number[] => [d.getFullYear(), d.getMonth(), d.getDate()]
      expect(onSelect).toHaveBeenCalledTimes(1)
      expect(ymd(onSelect.mock.calls[0][0])).toEqual([2025, 5, 18])
      // 月历自己翻到这个月时还会再报一次月份：第一次是「今天」这颗按钮给的那一天
      expect(onMonthChange).toHaveBeenCalled()
      expect(ymd(onMonthChange.mock.calls[0][0])).toEqual([2025, 5, 18])
    }
  )

  it.each([true, false])('CV-9 拖动侧栏时不画月历（hideWeekNumber=%s）', (hideWeekNumber) => {
    mount({ hideWeekNumber, isResizing: true })
    expect(picker()).toBeNull()
    expect(container.querySelector('td[data-day]')).toBeNull()
    // 列表那一半照常
    expect(container.textContent).toContain(en.sidebar.noSessionsOnDay)
  })
})

describe('CalendarView 的专注模式淡化（dim）', () => {
  it('CV-10 不传 dim、没有会话：月历与那句话都不淡', () => {
    mount()
    expect(grid()).not.toBeNull()
    expect(emptyHint()).not.toBeNull()
    expect(fadeOf(grid())).toBe('none')
    expect(fadeOf(emptyHint()!)).toBe('none')
    // 过渡类常在，不算淡
    expect(grid().className.split(/\s+/)).toContain('transition-opacity')
  })

  it('CV-11 dim: false 与不传一样', () => {
    mount({ dim: false })
    expect(fadeOf(grid())).toBe('none')
    expect(fadeOf(emptyHint()!)).toBe('none')
  })

  it('CV-12 dim: true、没有会话：月历与那句话都淡', () => {
    mount({ dim: true })
    expect(fadeOf(grid())).toBe('faded')
    expect(fadeOf(emptyHint()!)).toBe('faded')
    expect(grid().querySelector('.rdp-root')).not.toBeNull()
  })

  it('CV-13 dim: true、有会话：月历淡；会话列表与 dayHeader 不被外层淡', () => {
    mount({
      dim: true,
      daySessions: [session('s1')],
      dayHeader: createElement('div', { 'data-test-day-header': '' }, 'header'),
      renderGroupedSessionsForDay: () => createElement('div', { 'data-test-list': '' }, 'list')
    })
    expect(fadeOf(grid())).toBe('faded')
    expect(emptyHint()).toBeNull()
    expectNoFadedAncestor(container.querySelector('[data-test-list]')!)
    expectNoFadedAncestor(container.querySelector('[data-test-day-header]')!)
  })

  it('CV-14 dim: true 拖动侧栏：占位期间外层照淡，拖完月历回来仍淡', () => {
    mount({ dim: true, isResizing: true })
    expect(picker()).toBeNull()
    expect(grid()).not.toBeNull()
    expect(fadeOf(grid())).toBe('faded')
    expect(grid().querySelector('[aria-hidden]')).not.toBeNull()
    mount({ dim: true, isResizing: false })
    expect(picker()).not.toBeNull()
    expect(fadeOf(grid())).toBe('faded')
  })

  it('CV-15 dim true → false 重渲染：淡去掉', () => {
    mount({ dim: true })
    expect(fadeOf(grid())).toBe('faded')
    mount({ dim: false })
    expect(fadeOf(grid())).toBe('none')
    expect(fadeOf(emptyHint()!)).toBe('none')
  })
})

function formatYmd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const ymdTuple = (d: Date): [number, number, number] => [d.getFullYear(), d.getMonth(), d.getDate()]

const toggleBtn = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('[data-calendar-toggle]')
const prevWeekBtn = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('[data-calendar-prev-week]')
const nextWeekBtn = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('[data-calendar-next-week]')
const weekDayCell = (key: string): HTMLElement =>
  container.querySelector<HTMLElement>(`[data-day="${key}"]`)!

describe('weekDaysOf 纯函数', () => {
  it('WD-1 普通周中（周三）：返回周一至周日共 7 天，顺序递增且时分秒归零', () => {
    const days = weekDaysOf(new Date(2025, 2, 12, 15, 45, 30, 500))
    expect(days).toHaveLength(7)
    expect(days.map(formatYmd)).toEqual([
      '2025-03-10',
      '2025-03-11',
      '2025-03-12',
      '2025-03-13',
      '2025-03-14',
      '2025-03-15',
      '2025-03-16'
    ])
    for (let i = 0; i < days.length; i++) {
      const d = days[i]
      expect([d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]).toEqual([
        0, 0, 0, 0
      ])
      if (i > 0) expect(d.getTime()).toBeGreaterThan(days[i - 1].getTime())
    }
  })

  it('WD-2 边界日（周一与周日）：均返回同一周 03-10–03-16', () => {
    const monday = new Date(2025, 2, 10)
    const sunday = new Date(2025, 2, 16)
    expect(sunday.getDay()).toBe(0)
    const expected = [
      '2025-03-10',
      '2025-03-11',
      '2025-03-12',
      '2025-03-13',
      '2025-03-14',
      '2025-03-15',
      '2025-03-16'
    ]
    expect(weekDaysOf(monday).map(formatYmd)).toEqual(expected)
    expect(weekDaysOf(sunday).map(formatYmd)).toEqual(expected)
  })

  it('WD-3 跨月周（月初与月末）：均返回 2026-11-30 至 2026-12-06', () => {
    const expected = [
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06'
    ]
    expect(weekDaysOf(new Date(2026, 10, 30)).map(formatYmd)).toEqual(expected)
    expect(weekDaysOf(new Date(2026, 11, 2)).map(formatYmd)).toEqual(expected)
  })

  it('WD-4 跨年周：均返回 2025-12-29 至 2026-01-04', () => {
    const expected = [
      '2025-12-29',
      '2025-12-30',
      '2025-12-31',
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      '2026-01-04'
    ]
    expect(weekDaysOf(new Date(2025, 11, 31)).map(formatYmd)).toEqual(expected)
    expect(weekDaysOf(new Date(2026, 0, 1)).map(formatYmd)).toEqual(expected)
  })

  it('WD-5 闰年 2 月跨月周：返回 2024-02-26 至 2024-03-03', () => {
    expect(weekDaysOf(new Date(2024, 1, 29)).map(formatYmd)).toEqual([
      '2024-02-26',
      '2024-02-27',
      '2024-02-28',
      '2024-02-29',
      '2024-03-01',
      '2024-03-02',
      '2024-03-03'
    ])
  })
})

describe('CalendarView 可折叠周视图（collapsible）', () => {
  it.each([undefined, false])(
    'CV-16 桌面默认（collapsible=%s）：月历视图，无折叠与切周按钮',
    (collapsible) => {
      mount(collapsible === undefined ? {} : { collapsible })
      expect(grid().getAttribute('data-calendar-view')).toBe('month')
      expect(picker()).not.toBeNull()
      expect(toggleBtn()).toBeNull()
      expect(prevWeekBtn()).toBeNull()
      expect(nextWeekBtn()).toBeNull()
    }
  )

  it('CV-17 collapsible: true 默认折叠为单周视图', () => {
    mount({ collapsible: true })
    expect(grid().getAttribute('data-calendar-view')).toBe('week')
    expect(picker()).toBeNull()
    const days = [...container.querySelectorAll<HTMLElement>('[data-day]')].map((el) =>
      el.getAttribute('data-day')
    )
    expect(days).toEqual([
      '2025-03-10',
      '2025-03-11',
      '2025-03-12',
      '2025-03-13',
      '2025-03-14',
      '2025-03-15',
      '2025-03-16'
    ])
    const toggle = toggleBtn()
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-expanded')).toBe('false')
    expect(toggle!.getAttribute('aria-label')).toBe(en.sidebar.expandMonth)
  })

  it('CV-18 展开月历与收起回周视图', () => {
    mount({ collapsible: true })
    expect(grid().getAttribute('data-calendar-view')).toBe('week')

    act(() => toggleBtn()!.click())
    expect(grid().getAttribute('data-calendar-view')).toBe('month')
    expect(picker()).not.toBeNull()
    const collapse = toggleBtn()
    expect(collapse).not.toBeNull()
    expect(collapse!.getAttribute('aria-expanded')).toBe('true')
    expect(collapse!.getAttribute('aria-label')).toBe(en.sidebar.collapseWeek)

    act(() => collapse!.click())
    expect(grid().getAttribute('data-calendar-view')).toBe('week')
    expect(picker()).toBeNull()
    expect(container.querySelectorAll('[data-day]')).toHaveLength(7)
    expect(toggleBtn()!.getAttribute('aria-expanded')).toBe('false')
  })

  it('CV-19 周视图上一周 / 下一周（同月内）：仅 onSelect，不调 onMonthChange', () => {
    const onSelect = vi.fn<(date: Date) => void>()
    const onMonthChange = vi.fn<(date: Date) => void>()
    mount({
      collapsible: true,
      selected: MARCH_14,
      month: MARCH_14,
      onSelect,
      onMonthChange
    })

    act(() => prevWeekBtn()!.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onSelect.mock.calls[0][0])).toEqual([2025, 2, 7])
    expect(onMonthChange).not.toHaveBeenCalled()

    act(() => nextWeekBtn()!.click())
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(ymdTuple(onSelect.mock.calls[1][0])).toEqual([2025, 2, 21])
    expect(onMonthChange).not.toHaveBeenCalled()
  })

  it('CV-20 周视图上一周 / 下一周（跨月与跨年）：同步 onSelect 与 onMonthChange', () => {
    const onSelect = vi.fn<(date: Date) => void>()
    const onMonthChange = vi.fn<(date: Date) => void>()
    const mar4 = new Date(2025, 2, 4)
    mount({
      collapsible: true,
      selected: mar4,
      month: mar4,
      onSelect,
      onMonthChange
    })
    act(() => prevWeekBtn()!.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onSelect.mock.calls[0][0])).toEqual([2025, 1, 25])
    expect(onMonthChange).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onMonthChange.mock.calls[0][0])).toEqual([2025, 1, 25])

    onSelect.mockReset()
    onMonthChange.mockReset()
    const dec30 = new Date(2025, 11, 30)
    mount({
      collapsible: true,
      selected: dec30,
      month: dec30,
      onSelect,
      onMonthChange
    })
    act(() => nextWeekBtn()!.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onSelect.mock.calls[0][0])).toEqual([2026, 0, 6])
    expect(onMonthChange).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onMonthChange.mock.calls[0][0])).toEqual([2026, 0, 6])
  })

  it('CV-21 周视图点击「今天」：onSelect 与 onMonthChange 均收到今天', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2025, 5, 18, 15, 30, 0))
    const onSelect = vi.fn<(date: Date) => void>()
    const onMonthChange = vi.fn<(date: Date) => void>()
    mount({
      collapsible: true,
      selected: MARCH_14,
      month: MARCH_14,
      onSelect,
      onMonthChange
    })
    const today = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => (b.textContent ?? '').trim() === en.sidebar.today
    )!
    act(() => today.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onSelect.mock.calls[0][0])).toEqual([2025, 5, 18])
    expect(onMonthChange).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onMonthChange.mock.calls[0][0])).toEqual([2025, 5, 18])
  })

  it('CV-22 周视图点击任意一天（同月 vs 跨月邻月日）', () => {
    const onSelect = vi.fn<(date: Date) => void>()
    const onMonthChange = vi.fn<(date: Date) => void>()
    const dec2 = new Date(2026, 11, 2)
    mount({
      collapsible: true,
      selected: dec2,
      month: dec2,
      onSelect,
      onMonthChange
    })

    act(() => weekDayCell('2026-12-04').querySelector('button')!.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onSelect.mock.calls[0][0])).toEqual([2026, 11, 4])
    expect(onMonthChange).not.toHaveBeenCalled()

    act(() => weekDayCell('2026-11-30').querySelector('button')!.click())
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(ymdTuple(onSelect.mock.calls[1][0])).toEqual([2026, 10, 30])
    expect(onMonthChange).toHaveBeenCalledTimes(1)
    expect(ymdTuple(onMonthChange.mock.calls[0][0])).toEqual([2026, 10, 30])
  })

  it('CV-23 周视图圆点标记与选中态', () => {
    mount({
      collapsible: true,
      selected: MARCH_14,
      month: MARCH_14,
      daysWithSessions: [new Date(2025, 2, 10), new Date(2025, 2, 12)],
      daysWithReports: [new Date(2025, 2, 11), new Date(2025, 2, 12)]
    })

    const dotCount = (key: string): number =>
      weekDayCell(key).querySelectorAll('span[aria-hidden="true"] > span').length

    // 仅会话日
    expect(weekDayCell('2025-03-10').classList.contains('rdp-has-sessions')).toBe(true)
    expect(weekDayCell('2025-03-10').classList.contains('rdp-has-report')).toBe(false)
    expect(dotCount('2025-03-10')).toBe(1)

    // 仅日报日
    expect(weekDayCell('2025-03-11').classList.contains('rdp-has-sessions')).toBe(false)
    expect(weekDayCell('2025-03-11').classList.contains('rdp-has-report')).toBe(true)
    expect(dotCount('2025-03-11')).toBe(1)

    // 两者皆有日
    expect(weekDayCell('2025-03-12').classList.contains('rdp-has-sessions')).toBe(true)
    expect(weekDayCell('2025-03-12').classList.contains('rdp-has-report')).toBe(true)
    expect(dotCount('2025-03-12')).toBe(2)

    // 两者皆无日
    expect(weekDayCell('2025-03-13').classList.contains('rdp-has-sessions')).toBe(false)
    expect(weekDayCell('2025-03-13').classList.contains('rdp-has-report')).toBe(false)
    expect(dotCount('2025-03-13')).toBe(0)

    // 选中态：选中日 aria-pressed="true"，其余 6 天为 "false"
    const allDays = [
      '2025-03-10',
      '2025-03-11',
      '2025-03-12',
      '2025-03-13',
      '2025-03-14',
      '2025-03-15',
      '2025-03-16'
    ]
    for (const key of allDays) {
      const btn = weekDayCell(key).querySelector('button')!
      expect(btn.getAttribute('aria-pressed'), key).toBe(key === '2025-03-14' ? 'true' : 'false')
    }
  })

  it('CV-24 周视图跨月日样式区分：邻月日带 opacity-50，当月普通日不带', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2025, 5, 18, 12, 0, 0))
    const dec2 = new Date(2026, 11, 2)
    mount({ collapsible: true, selected: dec2, month: dec2 })
    const outsideBtn = weekDayCell('2026-11-30').querySelector('button')!
    const currentBtn = weekDayCell('2026-12-03').querySelector('button')!
    expect(outsideBtn.className.split(/\s+/)).toContain('opacity-50')
    expect(currentBtn.className.split(/\s+/)).not.toContain('opacity-50')
  })

  it('CV-25 周视图与现有能力正交（dayHeader、daySessions、isResizing、dim）', () => {
    // 1. 空态 + dayHeader + dim: true
    const renderEmpty = vi.fn(() => null)
    mount({
      collapsible: true,
      dim: true,
      daySessions: [],
      dayHeader: createElement('div', { 'data-test-day-header': '' }, 'week header'),
      renderGroupedSessionsForDay: renderEmpty
    })
    expect(grid().getAttribute('data-calendar-view')).toBe('week')
    expect(container.querySelector('[data-test-day-header]')!.textContent).toBe('week header')
    expect(container.textContent).toContain(en.sidebar.noSessionsOnDay)
    expect(renderEmpty).not.toHaveBeenCalled()
    expect(fadeOf(grid())).toBe('faded')
    expect(fadeOf(emptyHint()!)).toBe('faded')

    // 2. 有会话 + dim: true
    const list = [session('s1')]
    const renderList = vi.fn((sessions: Session[]) =>
      createElement('div', { 'data-test-list': '' }, sessions.map((s) => s.id).join(','))
    )
    mount({
      collapsible: true,
      dim: true,
      daySessions: list,
      dayHeader: createElement('div', { 'data-test-day-header': '' }, 'week header'),
      renderGroupedSessionsForDay: renderList
    })
    expect(renderList).toHaveBeenCalled()
    expect(container.querySelector('[data-test-list]')!.textContent).toBe('s1')
    expect(emptyHint()).toBeNull()
    expectNoFadedAncestor(container.querySelector('[data-test-list]')!)
    expectNoFadedAncestor(container.querySelector('[data-test-day-header]')!)

    // 3. isResizing: true
    mount({ collapsible: true, dim: true, isResizing: true })
    expect(container.querySelector('[data-day]')).toBeNull()
    expect(toggleBtn()).toBeNull()
    expect(grid().querySelector('[aria-hidden]')).not.toBeNull()
    expect(fadeOf(grid())).toBe('faded')
  })

  it('CV-26 周视图 i18n（en / zh / ja）', async () => {
    const cases: Array<{
      lng: 'en' | 'zh' | 'ja'
      caption: string
      weekdays: string[]
      res: typeof en
    }> = [
      {
        lng: 'en',
        caption: 'March 2025',
        weekdays: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'],
        res: en
      },
      {
        lng: 'zh',
        caption: '2025年3月',
        weekdays: ['一', '二', '三', '四', '五', '六', '日'],
        res: zh
      },
      {
        lng: 'ja',
        caption: '2025年3月',
        weekdays: ['月', '火', '水', '木', '金', '土', '日'],
        res: ja
      }
    ]
    try {
      for (const { lng, caption, weekdays, res } of cases) {
        await act(async () => {
          await i18n.changeLanguage(lng)
        })
        mount({ collapsible: true, selected: MARCH_14, month: MARCH_14 })
        expect(toggleBtn()!.textContent).toBe(caption)
        expect(toggleBtn()!.getAttribute('aria-label')).toBe(res.sidebar.expandMonth)
        expect(prevWeekBtn()!.getAttribute('aria-label')).toBe(res.sidebar.prevWeek)
        expect(nextWeekBtn()!.getAttribute('aria-label')).toBe(res.sidebar.nextWeek)
        const todayBtn = [...container.querySelectorAll<HTMLButtonElement>('nav button')].find(
          (b) => (b.textContent ?? '').trim() === res.sidebar.today
        )
        expect(todayBtn).toBeDefined()

        const weekdayGrid = container.querySelector('.grid.grid-cols-7.text-text-tertiary')!
        const renderedWeekdays = [...weekdayGrid.children].map((el) => el.textContent)
        expect(renderedWeekdays).toEqual(weekdays)

        // 展开后验证收起按钮的 aria-label 与文案，再收起复位
        act(() => toggleBtn()!.click())
        expect(toggleBtn()!.getAttribute('aria-label')).toBe(res.sidebar.collapseWeek)
        expect(toggleBtn()!.textContent).toBe(res.sidebar.collapseWeek)
        act(() => toggleBtn()!.click())
      }
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en')
      })
    }
  })
})
