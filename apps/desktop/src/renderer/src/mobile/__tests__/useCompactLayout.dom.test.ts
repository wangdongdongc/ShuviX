// @vitest-environment jsdom
/**
 * 手机布局判别 Hook（mobile/useCompactLayout.ts，jsdom）。
 *
 * 契约：
 * - 仅 web 宿主启用（桌面宿主恒为 false，不碰 matchMedia，也不注册 document 焦点监听）。
 * - 两条触发路径：窄屏（`width < 640px`，始终实时生效）与触屏矮横屏（`coarse && width < 960px && height <= 500px`）。
 * - 中屏（640–959px）触屏下若当前为桌面布局且可编辑控件聚焦，高度缩至 ≤ 500px 视为软键盘弹出，抑制切入手机布局；
 *   失焦后经过 `KEYBOARD_DISMISS_SETTLE_MS`（600ms）宽限期再重新判定；已在手机布局时不受抑制影响。
 * - 多消费者共享底层 MQL 与 document 捕获监听，全量卸载后彻底清理并恢复干净状态。
 *
 * 用例清单（CL-01 ~ CL-24）：
 *   CL-01 导出常量契约
 *   CL-02 桌面宿主永不进入手机布局
 *   CL-03 缺少 window.matchMedia 安全降级
 *   CL-04 窄屏路径与 640px 边界实时生效
 *   CL-05 触屏手机横屏路径与尺寸边界（无输入聚焦）
 *   CL-06 全屏 iPad 横屏（宽 ≥ 960px）绝不切入手机布局
 *   CL-07 触屏能力与高度动态切换（无聚焦）
 *   CL-08 中屏触屏软键盘抑制核心路径（<textarea>）
 *   CL-09 文本类 <input> 均触发抑制
 *   CL-10 contenteditable 及内部子节点触发抑制
 *   CL-11 Shadow DOM 内可编辑元素触发抑制
 *   CL-12 禁用、只读与非文本控件不触发抑制
 *   CL-13 抑制期间失焦不闪烁 + 键盘正常收起后恢复干净状态
 *   CL-14 抑制期间焦点切换至另一可编辑控件保持桌面布局
 *   CL-15 抑制期间失焦且视口持久矮屏，宽限期满后切入手机布局（含非文本失焦不顺延）
 *   CL-16 抑制期间宽度缩窄到 < 640px 立即切入手机布局
 *   CL-17 抑制期间短暂失焦后在宽限期内重新聚焦同一控件
 *   CL-18 抑制期间触屏退化为细指针
 *   CL-19 已在手机竖屏打字时旋转到手机横屏不跳回桌面
 *   CL-20 已在手机横屏中聚焦/失焦保持手机布局，转高屏时切回桌面
 *   CL-21 初始挂载即处于手机横屏且某输入框已有焦点
 *   CL-22 多消费者共享监听与后挂载抑制态一致性
 *   CL-23 部分卸载不破坏剩余消费者，全量卸载彻底清理监听与未完成定时器
 *   CL-24 全部卸载后重新挂载状态干净
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const host = vi.hoisted(() => ({ web: true }))
vi.mock('../../host/hostMedia', () => ({
  get isWebHost() {
    return host.web
  }
}))

import {
  COMPACT_LAYOUT_QUERY,
  COMPACT_SHORT_TOUCH_QUERY,
  COMPACT_WIDTH_QUERY,
  KEYBOARD_DISMISS_SETTLE_MS,
  useCompactLayout
} from '../useCompactLayout'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface ViewportState {
  width: number
  height: number
  coarse: boolean
}

interface MqlRecord {
  query: string
  added: Array<() => void>
  removed: Array<() => void>
  live: Set<() => void>
}

function evaluateClause(clause: string, vp: ViewportState): boolean {
  const parts = clause
    .split(/\band\b/i)
    .map((p) => p.trim())
    .filter(Boolean)
  for (const part of parts) {
    const maxWidth = /^\(\s*max-width\s*:\s*([\d.]+)px\s*\)$/i.exec(part)
    if (maxWidth) {
      if (!(vp.width <= Number(maxWidth[1]))) return false
      continue
    }
    const minWidth = /^\(\s*min-width\s*:\s*([\d.]+)px\s*\)$/i.exec(part)
    if (minWidth) {
      if (!(vp.width >= Number(minWidth[1]))) return false
      continue
    }
    const maxHeight = /^\(\s*max-height\s*:\s*([\d.]+)px\s*\)$/i.exec(part)
    if (maxHeight) {
      if (!(vp.height <= Number(maxHeight[1]))) return false
      continue
    }
    const minHeight = /^\(\s*min-height\s*:\s*([\d.]+)px\s*\)$/i.exec(part)
    if (minHeight) {
      if (!(vp.height >= Number(minHeight[1]))) return false
      continue
    }
    const pointer = /^\(\s*pointer\s*:\s*(coarse|fine)\s*\)$/i.exec(part)
    if (pointer) {
      const wantCoarse = pointer[1].toLowerCase() === 'coarse'
      if (vp.coarse !== wantCoarse) return false
      continue
    }
    throw new Error(`Unsupported media query clause in test stub: ${part}`)
  }
  return true
}

function evaluateMediaQuery(query: string, vp: ViewportState): boolean {
  return query
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
    .some((clause) => evaluateClause(clause, vp))
}

let viewport: ViewportState = { width: 1280, height: 800, coarse: false }

const media = {
  queries: [] as string[],
  records: [] as MqlRecord[],
  addedFor(query: string): Array<() => void> {
    return this.records.filter((r) => r.query === query).flatMap((r) => r.added)
  },
  removedFor(query: string): Array<() => void> {
    return this.records.filter((r) => r.query === query).flatMap((r) => r.removed)
  },
  liveFor(query: string): Array<() => void> {
    return this.records.filter((r) => r.query === query).flatMap((r) => [...r.live])
  },
  reset(): void {
    this.queries = []
    this.records = []
  }
}

const matchMediaMock = vi.fn((query: string) => {
  media.queries.push(query)
  const record: MqlRecord = {
    query,
    added: [],
    removed: [],
    live: new Set()
  }
  media.records.push(record)
  return {
    get matches() {
      return evaluateMediaQuery(query, viewport)
    },
    media: query,
    addEventListener: (type: string, fn: () => void) => {
      if (type !== 'change') return
      record.added.push(fn)
      record.live.add(fn)
    },
    removeEventListener: (type: string, fn: () => void) => {
      if (type !== 'change') return
      record.removed.push(fn)
      record.live.delete(fn)
    }
  }
})

/** 原子更新视口状态，仅对 `.matches` 发生翻转的 MQL 派发 `change` 事件 */
function setViewport(patch: Partial<ViewportState>): void {
  const prev = new Map<MqlRecord, boolean>()
  for (const rec of media.records) {
    if (rec.live.size > 0) {
      prev.set(rec, evaluateMediaQuery(rec.query, viewport))
    }
  }
  viewport = { ...viewport, ...patch }
  const toNotify: Array<() => void> = []
  for (const [rec, wasMatching] of prev) {
    const nowMatching = evaluateMediaQuery(rec.query, viewport)
    if (nowMatching !== wasMatching) {
      toNotify.push(...rec.live)
    }
  }
  if (toNotify.length > 0) {
    act(() => {
      for (const fn of toNotify) fn()
    })
  }
}

interface MountedProbe {
  value: () => boolean
  renders: () => number
  history: boolean[]
  unmount: () => void
}

const activeRoots = new Set<Root>()
let fixtureHost: HTMLDivElement

function mountProbe(id = 'default'): MountedProbe {
  const container = document.createElement('div')
  fixtureHost.appendChild(container)
  const root = createRoot(container)
  activeRoots.add(root)
  const history: boolean[] = []
  let renders = 0

  function Probe(): React.JSX.Element {
    const compact = useCompactLayout()
    renders++
    history.push(compact)
    return createElement('span', { 'data-probe': id, 'data-compact': String(compact) })
  }

  act(() => root.render(createElement(Probe)))

  return {
    value: () => container.querySelector('[data-compact]')?.getAttribute('data-compact') === 'true',
    renders: () => renders,
    history,
    unmount: () => {
      if (!activeRoots.has(root)) return
      act(() => root.unmount())
      activeRoots.delete(root)
      container.remove()
    }
  }
}

function appendFixture<T extends HTMLElement>(el: T): T {
  fixtureHost.appendChild(el)
  return el
}

function focusEl(el: HTMLElement): void {
  act(() => {
    el.focus()
  })
}

function blurEl(el: HTMLElement): void {
  act(() => {
    el.blur()
  })
}

function advanceTimers(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

let setTimeoutSpy: ReturnType<typeof vi.spyOn>
let clearTimeoutSpy: ReturnType<typeof vi.spyOn>

/** 返回截至目前以 KEYBOARD_DISMISS_SETTLE_MS 调度的定时器句柄列表 */
function scheduledSettleTimerIds(): unknown[] {
  const ids: unknown[] = []
  setTimeoutSpy.mock.calls.forEach((args, idx) => {
    if (args[1] === KEYBOARD_DISMISS_SETTLE_MS) {
      ids.push(setTimeoutSpy.mock.results[idx]?.value)
    }
  })
  return ids
}

/** 返回已被 clearTimeout 取消的定时器句柄集合 */
function clearedTimerIds(): Set<unknown> {
  return new Set(clearTimeoutSpy.mock.calls.map(([id]) => id))
}

beforeEach(() => {
  vi.useFakeTimers()
  setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
  clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
  host.web = true
  viewport = { width: 1280, height: 800, coarse: false }
  media.reset()
  matchMediaMock.mockClear()
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMediaMock
  })
  fixtureHost = document.createElement('div')
  document.body.appendChild(fixtureHost)
})

afterEach(() => {
  for (const root of [...activeRoots]) {
    act(() => root.unmount())
    activeRoots.delete(root)
  }
  fixtureHost.remove()
  delete (window as { matchMedia?: unknown }).matchMedia
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('useCompactLayout', () => {
  it('CL-01 exports exact query strings and settle timeout constants', () => {
    expect(COMPACT_WIDTH_QUERY).toBe('(max-width: 639.98px)')
    expect(COMPACT_SHORT_TOUCH_QUERY).toBe(
      '(pointer: coarse) and (max-width: 959.98px) and (max-height: 500px)'
    )
    expect(COMPACT_LAYOUT_QUERY).toBe(`${COMPACT_WIDTH_QUERY}, ${COMPACT_SHORT_TOUCH_QUERY}`)
    expect(KEYBOARD_DISMISS_SETTLE_MS).toBe(600)
  })

  it('CL-02 desktop host never enters compact layout and registers no listeners', () => {
    host.web = false
    const docAddSpy = vi.spyOn(document, 'addEventListener')

    setViewport({ width: 390, height: 844, coarse: false })
    const p1 = mountProbe('narrow')
    expect(p1.value()).toBe(false)
    p1.unmount()

    setViewport({ width: 844, height: 390, coarse: true })
    const p2 = mountProbe('short-touch')
    expect(p2.value()).toBe(false)
    p2.unmount()

    expect(matchMediaMock).not.toHaveBeenCalled()
    const focusCalls = docAddSpy.mock.calls.filter(
      ([type]) => type === 'focusin' || type === 'focusout'
    )
    expect(focusCalls).toHaveLength(0)
  })

  it('CL-03 safely falls back to false when window.matchMedia is absent', () => {
    delete (window as { matchMedia?: unknown }).matchMedia
    let probe: MountedProbe | undefined
    expect(() => {
      probe = mountProbe()
    }).not.toThrow()
    expect(probe?.value()).toBe(false)
    expect(() => {
      probe?.unmount()
    }).not.toThrow()
  })

  it('CL-04 narrow width path and 640px boundary update live in both directions', () => {
    const cases: Array<[number, number, boolean]> = [
      [390, 844, true],
      [639, 800, true],
      [640, 800, false],
      [1280, 800, false]
    ]
    for (const [width, height, expected] of cases) {
      setViewport({ width, height, coarse: false })
      const probe = mountProbe()
      expect(probe.value()).toBe(expected)
      probe.unmount()
    }

    media.reset()
    setViewport({ width: 1280, height: 800, coarse: false })
    const probe = mountProbe()
    expect(probe.value()).toBe(false)
    expect(new Set(media.queries)).toEqual(
      new Set([COMPACT_WIDTH_QUERY, COMPACT_SHORT_TOUCH_QUERY])
    )

    let before = probe.renders()
    setViewport({ width: 390, height: 844 })
    expect(probe.value()).toBe(true)
    expect(probe.renders()).toBeGreaterThan(before)

    before = probe.renders()
    setViewport({ width: 1280, height: 800 })
    expect(probe.value()).toBe(false)
    expect(probe.renders()).toBeGreaterThan(before)

    setViewport({ width: 640, height: 800 })
    expect(probe.value()).toBe(false)

    before = probe.renders()
    setViewport({ width: 639, height: 800 })
    expect(probe.value()).toBe(true)
    expect(probe.renders()).toBeGreaterThan(before)

    before = probe.renders()
    setViewport({ width: 640, height: 800 })
    expect(probe.value()).toBe(false)
    expect(probe.renders()).toBeGreaterThan(before)

    expect(new Set(media.queries)).toEqual(
      new Set([COMPACT_WIDTH_QUERY, COMPACT_SHORT_TOUCH_QUERY])
    )
  })

  it('CL-05 touch phone landscape path and size boundaries without focus', () => {
    const cases: Array<[ViewportState, boolean]> = [
      [{ width: 844, height: 390, coarse: true }, true],
      [{ width: 956, height: 440, coarse: true }, true],
      [{ width: 640, height: 500, coarse: true }, true],
      [{ width: 959, height: 500, coarse: true }, true],
      [{ width: 844, height: 390, coarse: false }, false],
      [{ width: 844, height: 501, coarse: true }, false]
    ]
    for (const [vp, expected] of cases) {
      setViewport(vp)
      const probe = mountProbe()
      expect(probe.value()).toBe(expected)
      probe.unmount()
    }
  })

  it('CL-06 full-screen iPad landscape (width >= 960px) never enters compact layout', () => {
    const ipadTransitions: Array<[number, number, number]> = [
      [1024, 768, 400],
      [1180, 820, 420],
      [1194, 834, 430],
      [1366, 1024, 450]
    ]
    for (const [width, tallHeight, shortHeight] of ipadTransitions) {
      setViewport({ width, height: shortHeight, coarse: true })
      const direct = mountProbe()
      expect(direct.value()).toBe(false)
      direct.unmount()

      setViewport({ width, height: tallHeight, coarse: true })
      const probe = mountProbe()
      expect(probe.value()).toBe(false)
      setViewport({ height: shortHeight })
      expect(probe.value()).toBe(false)
      probe.unmount()
    }

    setViewport({ width: 960, height: 500, coarse: true })
    const boundary960 = mountProbe()
    expect(boundary960.value()).toBe(false)
    boundary960.unmount()

    setViewport({ width: 959, height: 500, coarse: true })
    const boundary959 = mountProbe()
    expect(boundary959.value()).toBe(true)
    boundary959.unmount()
  })

  it('CL-07 dynamic coarse pointer and height transitions without focus', () => {
    setViewport({ width: 844, height: 390, coarse: false })
    const pointerProbe = mountProbe('pointer')
    expect(pointerProbe.value()).toBe(false)
    setViewport({ coarse: true })
    expect(pointerProbe.value()).toBe(true)
    setViewport({ coarse: false })
    expect(pointerProbe.value()).toBe(false)
    pointerProbe.unmount()

    setViewport({ width: 844, height: 700, coarse: true })
    const heightProbe = mountProbe('height')
    expect(heightProbe.value()).toBe(false)
    setViewport({ height: 450 })
    expect(heightProbe.value()).toBe(true)
    setViewport({ height: 700 })
    expect(heightProbe.value()).toBe(false)
    heightProbe.unmount()
  })

  it('CL-08 mid-width touch soft keyboard suppression for <textarea> without extra re-renders', () => {
    for (const [width, height] of [
      [768, 1024],
      [700, 800]
    ] as const) {
      setViewport({ width, height, coarse: true })
      const probe = mountProbe()
      expect(probe.value()).toBe(false)

      const textarea = appendFixture(document.createElement('textarea'))
      focusEl(textarea)
      expect(document.activeElement).toBe(textarea)

      const beforeRenders = probe.renders()
      setViewport({ height: 420 })
      expect(probe.value()).toBe(false)
      expect(probe.renders()).toBe(beforeRenders)

      blurEl(textarea)
      textarea.remove()
      probe.unmount()
    }
  })

  it('CL-09 text-like <input> types all trigger soft keyboard suppression', () => {
    const inputTypes: Array<string | undefined> = [
      undefined,
      'text',
      'search',
      'email',
      'url',
      'tel',
      'password',
      'number'
    ]
    for (const type of inputTypes) {
      setViewport({ width: 768, height: 1024, coarse: true })
      const probe = mountProbe()
      expect(probe.value()).toBe(false)

      const input = appendFixture(document.createElement('input'))
      if (type !== undefined) input.type = type
      focusEl(input)
      expect(document.activeElement).toBe(input)

      setViewport({ height: 420 })
      expect(probe.value(), `input[type=${type ?? '(default)'}]`).toBe(false)

      blurEl(input)
      input.remove()
      probe.unmount()
    }
  })

  it('CL-10 contenteditable hosts and focusable descendants trigger suppression', () => {
    const cases: Array<{
      label: string
      create: () => { host: HTMLElement; target: HTMLElement }
    }> = [
      {
        label: 'contenteditable=""',
        create: () => {
          const el = document.createElement('div')
          el.setAttribute('contenteditable', '')
          el.tabIndex = 0
          return { host: el, target: el }
        }
      },
      {
        label: 'contenteditable="true"',
        create: () => {
          const el = document.createElement('div')
          el.setAttribute('contenteditable', 'true')
          el.tabIndex = 0
          return { host: el, target: el }
        }
      },
      {
        label: 'contenteditable="plaintext-only"',
        create: () => {
          const el = document.createElement('div')
          el.setAttribute('contenteditable', 'plaintext-only')
          el.tabIndex = 0
          return { host: el, target: el }
        }
      },
      {
        label: 'contenteditable="TRUE"',
        create: () => {
          const el = document.createElement('div')
          el.setAttribute('contenteditable', 'TRUE')
          el.tabIndex = 0
          return { host: el, target: el }
        }
      },
      {
        label: 'descendant inside contenteditable="true"',
        create: () => {
          const el = document.createElement('div')
          el.setAttribute('contenteditable', 'true')
          const inner = document.createElement('span')
          inner.tabIndex = 0
          inner.textContent = 'inner'
          el.appendChild(inner)
          return { host: el, target: inner }
        }
      }
    ]

    for (const { label, create } of cases) {
      setViewport({ width: 768, height: 1024, coarse: true })
      const probe = mountProbe()
      const { host: elHost, target } = create()
      appendFixture(elHost)
      focusEl(target)
      expect(document.activeElement, label).toBe(target)

      setViewport({ height: 420 })
      expect(probe.value(), label).toBe(false)

      blurEl(target)
      elHost.remove()
      probe.unmount()
    }
  })

  it('CL-11 editable controls inside single-level and nested open Shadow DOM trigger suppression', () => {
    for (const tag of ['textarea', 'input'] as const) {
      // Single-level open ShadowRoot
      setViewport({ width: 768, height: 1024, coarse: true })
      const p1 = mountProbe()
      const host1 = appendFixture(document.createElement('div'))
      const shadow1 = host1.attachShadow({ mode: 'open' })
      const control1 = document.createElement(tag)
      shadow1.appendChild(control1)
      focusEl(control1)
      expect(shadow1.activeElement).toBe(control1)

      setViewport({ height: 420 })
      expect(p1.value(), `1-level shadow <${tag}>`).toBe(false)
      blurEl(control1)
      host1.remove()
      p1.unmount()

      // Two-level nested open ShadowRoot
      setViewport({ width: 768, height: 1024, coarse: true })
      const p2 = mountProbe()
      const outerHost = appendFixture(document.createElement('div'))
      const outerShadow = outerHost.attachShadow({ mode: 'open' })
      const innerHost = document.createElement('div')
      outerShadow.appendChild(innerHost)
      const innerShadow = innerHost.attachShadow({ mode: 'open' })
      const control2 = document.createElement(tag)
      innerShadow.appendChild(control2)
      focusEl(control2)
      expect(innerShadow.activeElement).toBe(control2)

      setViewport({ height: 420 })
      expect(p2.value(), `2-level shadow <${tag}>`).toBe(false)
      blurEl(control2)
      outerHost.remove()
      p2.unmount()
    }
  })

  it('CL-12 disabled, readonly, and non-text controls do not suppress compact layout', () => {
    const nonTextInputTypes = [
      'button',
      'checkbox',
      'color',
      'file',
      'hidden',
      'image',
      'radio',
      'range',
      'reset',
      'submit'
    ] as const

    const cases: Array<{
      label: string
      expectFocused: boolean
      create: () => { host: HTMLElement; target: HTMLElement }
    }> = [
      {
        label: '<textarea disabled>',
        expectFocused: false,
        create: () => {
          const el = document.createElement('textarea')
          el.disabled = true
          return { host: el, target: el }
        }
      },
      {
        label: '<textarea readonly>',
        expectFocused: true,
        create: () => {
          const el = document.createElement('textarea')
          el.readOnly = true
          return { host: el, target: el }
        }
      },
      {
        label: '<input disabled>',
        expectFocused: false,
        create: () => {
          const el = document.createElement('input')
          el.disabled = true
          return { host: el, target: el }
        }
      },
      {
        label: '<input readonly>',
        expectFocused: true,
        create: () => {
          const el = document.createElement('input')
          el.readOnly = true
          return { host: el, target: el }
        }
      },
      ...nonTextInputTypes.map((type) => ({
        label: `<input type="${type}">`,
        expectFocused: type !== 'hidden',
        create: () => {
          const el = document.createElement('input')
          el.type = type
          return { host: el, target: el }
        }
      })),
      {
        label: '<button>',
        expectFocused: true,
        create: () => {
          const el = document.createElement('button')
          el.textContent = 'click'
          return { host: el, target: el }
        }
      },
      {
        label: '<div tabindex="0">',
        expectFocused: true,
        create: () => {
          const el = document.createElement('div')
          el.tabIndex = 0
          return { host: el, target: el }
        }
      },
      {
        label: '<span contenteditable="false" tabindex="0"> inside contenteditable="true"',
        expectFocused: true,
        create: () => {
          const parent = document.createElement('div')
          parent.setAttribute('contenteditable', 'true')
          const span = document.createElement('span')
          span.setAttribute('contenteditable', 'false')
          span.tabIndex = 0
          span.textContent = 'non-editable'
          parent.appendChild(span)
          return { host: parent, target: span }
        }
      }
    ]

    for (const { label, expectFocused, create } of cases) {
      setViewport({ width: 768, height: 1024, coarse: true })
      const probe = mountProbe()
      const { host: elHost, target } = create()
      appendFixture(elHost)
      focusEl(target)
      if (expectFocused) {
        expect(document.activeElement, label).toBe(target)
      }

      setViewport({ height: 420 })
      expect(probe.value(), label).toBe(true)

      blurEl(target)
      elHost.remove()
      probe.unmount()
    }
  })

  it('CL-13 blur during suppression avoids flicker and resets cleanly once viewport recovers', () => {
    setViewport({ width: 768, height: 1024, coarse: true })
    const probe = mountProbe()
    const textarea = appendFixture(document.createElement('textarea'))

    focusEl(textarea)
    setViewport({ height: 420 })
    expect(probe.value()).toBe(false)

    blurEl(textarea)
    expect(probe.value()).toBe(false)

    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS - 1)
    expect(probe.value()).toBe(false)

    // Keyboard finishes dismissing during grace window
    setViewport({ height: 1024 })
    expect(probe.value()).toBe(false)

    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS + 100)
    expect(probe.value()).toBe(false)

    // Later shrink without focus enters compact layout immediately
    setViewport({ height: 420 })
    expect(probe.value()).toBe(true)
  })

  it('CL-14 moving focus to another editable control during suppression stays desktop until final blur settles', () => {
    // (a) Synchronous focus transfer to <input type="text">
    setViewport({ width: 768, height: 1024, coarse: true })
    const p1 = mountProbe('sync')
    const ta1 = appendFixture(document.createElement('textarea'))
    const input1 = appendFixture(document.createElement('input'))
    input1.type = 'text'

    focusEl(ta1)
    setViewport({ height: 420 })
    expect(p1.value()).toBe(false)

    focusEl(input1)
    expect(document.activeElement).toBe(input1)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS + 200)
    expect(p1.value()).toBe(false)

    blurEl(input1)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS - 1)
    expect(p1.value()).toBe(false)
    advanceTimers(1)
    expect(p1.value()).toBe(true)
    p1.unmount()
    ta1.remove()
    input1.remove()

    // (b) Focus second input during grace period after blur
    setViewport({ width: 768, height: 1024, coarse: true })
    const p2 = mountProbe('grace')
    const ta2 = appendFixture(document.createElement('textarea'))
    const input2 = appendFixture(document.createElement('input'))
    input2.type = 'text'

    focusEl(ta2)
    setViewport({ height: 420 })
    blurEl(ta2)
    advanceTimers(300)
    focusEl(input2)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS + 200)
    expect(p2.value()).toBe(false)

    blurEl(input2)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS)
    expect(p2.value()).toBe(true)
    p2.unmount()
    ta2.remove()
    input2.remove()

    // (c) Focus transfer into Shadow DOM editable input
    setViewport({ width: 768, height: 1024, coarse: true })
    const p3 = mountProbe('shadow')
    const ta3 = appendFixture(document.createElement('textarea'))
    const shadowHost = appendFixture(document.createElement('div'))
    const shadow = shadowHost.attachShadow({ mode: 'open' })
    const shadowInput = document.createElement('input')
    shadowInput.type = 'text'
    shadow.appendChild(shadowInput)

    focusEl(ta3)
    setViewport({ height: 420 })
    blurEl(ta3)
    advanceTimers(200)
    focusEl(shadowInput)
    expect(shadow.activeElement).toBe(shadowInput)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS + 200)
    expect(p3.value()).toBe(false)

    blurEl(shadowInput)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS)
    expect(p3.value()).toBe(true)
    p3.unmount()
    ta3.remove()
    shadowHost.remove()
  })

  it('CL-15 persistent short height after blur switches to compact right when settle window expires (and non-text blur does not extend timer)', () => {
    setViewport({ width: 768, height: 1024, coarse: true })
    const probe = mountProbe()
    const textarea = appendFixture(document.createElement('textarea'))

    focusEl(textarea)
    setViewport({ height: 420 })
    expect(probe.value()).toBe(false)

    blurEl(textarea)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS - 1)
    expect(probe.value()).toBe(false)
    advanceTimers(1)
    expect(probe.value()).toBe(true)
    probe.unmount()
    textarea.remove()

    // Non-text control focus/blur during active settle timer does not postpone expiry
    setViewport({ width: 768, height: 1024, coarse: true })
    const probe2 = mountProbe('non-text-no-extend')
    const ta2 = appendFixture(document.createElement('textarea'))
    const button = appendFixture(document.createElement('button'))

    focusEl(ta2)
    setViewport({ height: 420 })
    expect(probe2.value()).toBe(false)

    blurEl(ta2)
    advanceTimers(300)
    focusEl(button)
    blurEl(button)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS - 301)
    expect(probe2.value()).toBe(false)
    advanceTimers(1)
    expect(probe2.value()).toBe(true)
  })

  it('CL-16 shrinking width below 640px immediately enters compact layout and cancels settle timer', () => {
    // (a) Textarea still focused in suppressed state
    setViewport({ width: 768, height: 1024, coarse: true })
    const p1 = mountProbe('focused')
    const ta1 = appendFixture(document.createElement('textarea'))

    focusEl(ta1)
    setViewport({ height: 420 })
    expect(p1.value()).toBe(false)

    setViewport({ width: 639, height: 420 })
    expect(p1.value()).toBe(true)
    p1.unmount()
    ta1.remove()

    // (b) Blurred with active settle timer counting down
    setViewport({ width: 768, height: 1024, coarse: true })
    const p2 = mountProbe('timer')
    const ta2 = appendFixture(document.createElement('textarea'))

    focusEl(ta2)
    setViewport({ height: 420 })
    blurEl(ta2)
    advanceTimers(200)
    const settleIds = scheduledSettleTimerIds()
    expect(settleIds).toHaveLength(1)

    setViewport({ width: 639, height: 420 })
    expect(p2.value()).toBe(true)
    expect(clearedTimerIds().has(settleIds[0])).toBe(true)

    const rendersAfter = p2.renders()
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS * 2)
    expect(p2.value()).toBe(true)
    expect(p2.renders()).toBe(rendersAfter)
  })

  it('CL-17 re-focusing the same editable control within grace period keeps desktop layout', () => {
    setViewport({ width: 768, height: 1024, coarse: true })
    const probe = mountProbe()
    const textarea = appendFixture(document.createElement('textarea'))

    focusEl(textarea)
    setViewport({ height: 420 })
    expect(probe.value()).toBe(false)

    blurEl(textarea)
    const settleIds = scheduledSettleTimerIds()
    expect(settleIds).toHaveLength(1)
    advanceTimers(300)
    expect(probe.value()).toBe(false)

    focusEl(textarea)
    expect(clearedTimerIds().has(settleIds[0])).toBe(true)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS + 200)
    expect(probe.value()).toBe(false)
  })

  it('CL-18 degrading pointer from coarse to fine during suppression clears timer and suppression flag', () => {
    setViewport({ width: 768, height: 1024, coarse: true })
    const probe = mountProbe()
    const textarea = appendFixture(document.createElement('textarea'))

    focusEl(textarea)
    setViewport({ height: 420 })
    expect(probe.value()).toBe(false)

    blurEl(textarea)
    const settleIds = scheduledSettleTimerIds()
    expect(settleIds).toHaveLength(1)

    setViewport({ coarse: false })
    expect(probe.value()).toBe(false)
    expect(clearedTimerIds().has(settleIds[0])).toBe(true)

    setViewport({ coarse: true })
    expect(probe.value()).toBe(true)
  })

  it('CL-19 rotating from portrait phone to landscape phone while typing never bounces to desktop', () => {
    setViewport({ width: 390, height: 844, coarse: true })
    const probe = mountProbe()
    expect(probe.value()).toBe(true)

    const textarea = appendFixture(document.createElement('textarea'))
    focusEl(textarea)

    setViewport({ width: 844, height: 390, coarse: true })
    expect(probe.value()).toBe(true)
    expect(probe.history.every((v) => v === true)).toBe(true)
  })

  it('CL-20 phone landscape stays compact across focus/blur and exits immediately when height grows', () => {
    setViewport({ width: 844, height: 390, coarse: true })
    const probe = mountProbe()
    expect(probe.value()).toBe(true)

    const textarea = appendFixture(document.createElement('textarea'))
    focusEl(textarea)
    expect(probe.value()).toBe(true)

    blurEl(textarea)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS + 200)
    expect(probe.value()).toBe(true)

    focusEl(textarea)
    expect(probe.value()).toBe(true)

    // Still focused, rotate/resize back to tall tablet portrait
    setViewport({ width: 768, height: 1024, coarse: true })
    expect(probe.value()).toBe(false)
  })

  it('CL-21 initial mount already in phone landscape with focused input returns true', () => {
    setViewport({ width: 844, height: 390, coarse: true })
    const input = appendFixture(document.createElement('input'))
    input.type = 'text'
    focusEl(input)
    expect(document.activeElement).toBe(input)

    const probe = mountProbe()
    expect(probe.value()).toBe(true)
  })

  it('CL-22 multiple consumers share listeners and late-mounted consumer inherits suppressed state', () => {
    const docAddSpy = vi.spyOn(document, 'addEventListener')
    setViewport({ width: 1280, height: 800, coarse: false })

    const probeA = mountProbe('A')
    const probeB = mountProbe('B')

    expect(media.addedFor(COMPACT_WIDTH_QUERY)).toHaveLength(1)
    expect(media.addedFor(COMPACT_SHORT_TOUCH_QUERY)).toHaveLength(1)
    const focusInAdds = docAddSpy.mock.calls.filter(([type]) => type === 'focusin')
    const focusOutAdds = docAddSpy.mock.calls.filter(([type]) => type === 'focusout')
    expect(focusInAdds).toHaveLength(1)
    expect(focusOutAdds).toHaveLength(1)

    setViewport({ width: 390, height: 844 })
    expect(probeA.value()).toBe(true)
    expect(probeB.value()).toBe(true)
    setViewport({ width: 1280, height: 800 })
    expect(probeA.value()).toBe(false)
    expect(probeB.value()).toBe(false)

    probeA.unmount()
    probeB.unmount()

    // Late-mounted consumer B while A is in suppressed 768x420 state
    setViewport({ width: 768, height: 1024, coarse: true })
    const consumerA = mountProbe('A-suppressed')
    const textarea = appendFixture(document.createElement('textarea'))
    focusEl(textarea)
    setViewport({ height: 420 })
    expect(consumerA.value()).toBe(false)

    const consumerB = mountProbe('B-late')
    expect(consumerB.value()).toBe(false)
    expect(consumerB.history).toEqual([false])

    blurEl(textarea)
    advanceTimers(KEYBOARD_DISMISS_SETTLE_MS)
    expect(consumerA.value()).toBe(true)
    expect(consumerB.value()).toBe(true)
  })

  it('CL-23 partial unmount keeps remaining consumer alive; final unmount cleans all listeners and timers', () => {
    const docAddSpy = vi.spyOn(document, 'addEventListener')
    const docRemoveSpy = vi.spyOn(document, 'removeEventListener')

    setViewport({ width: 768, height: 1024, coarse: true })
    const probeA = mountProbe('A')
    const probeB = mountProbe('B')

    const widthAdded = media.addedFor(COMPACT_WIDTH_QUERY)
    const shortTouchAdded = media.addedFor(COMPACT_SHORT_TOUCH_QUERY)
    expect(widthAdded).toHaveLength(1)
    expect(shortTouchAdded).toHaveLength(1)

    const focusInAdd = docAddSpy.mock.calls.find(([type]) => type === 'focusin')
    const focusOutAdd = docAddSpy.mock.calls.find(([type]) => type === 'focusout')
    expect(focusInAdd?.[2]).toBe(true)
    expect(focusOutAdd?.[2]).toBe(true)

    // Unmount A only: B keeps working
    probeA.unmount()
    expect(media.removedFor(COMPACT_WIDTH_QUERY)).toHaveLength(0)
    expect(media.removedFor(COMPACT_SHORT_TOUCH_QUERY)).toHaveLength(0)

    setViewport({ width: 390, height: 844 })
    expect(probeB.value()).toBe(true)
    setViewport({ width: 768, height: 1024 })
    expect(probeB.value()).toBe(false)

    // Enter suppressed state & start settle timer before unmounting last consumer B
    const textarea = appendFixture(document.createElement('textarea'))
    focusEl(textarea)
    setViewport({ height: 420 })
    expect(probeB.value()).toBe(false)
    blurEl(textarea)
    const settleIds = scheduledSettleTimerIds()
    expect(settleIds).toHaveLength(1)

    probeB.unmount()

    const widthRemoved = media.removedFor(COMPACT_WIDTH_QUERY)
    const shortTouchRemoved = media.removedFor(COMPACT_SHORT_TOUCH_QUERY)
    expect(widthRemoved).toHaveLength(1)
    expect(widthRemoved[0]).toBe(widthAdded[0])
    expect(shortTouchRemoved).toHaveLength(1)
    expect(shortTouchRemoved[0]).toBe(shortTouchAdded[0])
    expect(media.liveFor(COMPACT_WIDTH_QUERY)).toHaveLength(0)
    expect(media.liveFor(COMPACT_SHORT_TOUCH_QUERY)).toHaveLength(0)

    const focusInRemove = docRemoveSpy.mock.calls.find(([type]) => type === 'focusin')
    const focusOutRemove = docRemoveSpy.mock.calls.find(([type]) => type === 'focusout')
    expect(focusInRemove?.[1]).toBe(focusInAdd?.[1])
    expect(focusInRemove?.[2]).toBe(true)
    expect(focusOutRemove?.[1]).toBe(focusOutAdd?.[1])
    expect(focusOutRemove?.[2]).toBe(true)

    expect(clearedTimerIds().has(settleIds[0])).toBe(true)
    expect(() => advanceTimers(KEYBOARD_DISMISS_SETTLE_MS * 2)).not.toThrow()
  })

  it('CL-24 remounting after full unmount starts from clean state', () => {
    setViewport({ width: 768, height: 1024, coarse: true })
    const first = mountProbe('first')
    const textarea = appendFixture(document.createElement('textarea'))

    focusEl(textarea)
    setViewport({ height: 420 })
    expect(first.value()).toBe(false)
    blurEl(textarea)
    const settleIds = scheduledSettleTimerIds()
    expect(settleIds).toHaveLength(1)

    first.unmount()
    expect(clearedTimerIds().has(settleIds[0])).toBe(true)
    textarea.remove()

    setViewport({ width: 844, height: 390, coarse: true })
    const second = mountProbe('second')
    expect(second.value()).toBe(true)

    setViewport({ height: 700 })
    expect(second.value()).toBe(false)
    setViewport({ height: 390 })
    expect(second.value()).toBe(true)
  })
})
