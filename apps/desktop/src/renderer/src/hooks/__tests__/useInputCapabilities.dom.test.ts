// @vitest-environment jsdom
/**
 * 输入能力与响应式视口感知（hooks/useInputCapabilities.ts，jsdom）。
 *
 *   IC-1 断点与输入能力初始读取（含 960px ≤ w < 1120px 侧栏停靠而面板浮层的组合态）
 *   IC-2 matchMedia 动态变更、重渲染订阅稳定、卸载清理
 *   IC-3 缺少 window.matchMedia 安全降级
 *   IC-4 Web 宿主软键盘弹出同步高度与防滚动偏移（含 scrollY / vv.offsetTop 两种偏移与零偏移不冗余调用）
 *   IC-5 软键盘阈值边界（80 / 81）与收起清理
 *   IC-6 组件卸载清理 --app-viewport-h 与 visualViewport 监听
 *   IC-7 宿主隔离（Electron 桌面）与缺失 visualViewport 降级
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
  COARSE_POINTER_QUERY,
  DRAWER_SIDEBAR_QUERY,
  NO_HOVER_QUERY,
  OVERLAY_SESSION_PANEL_QUERY,
  useCoarsePointer,
  useDrawerSidebar,
  useNoHover,
  useOverlaySessionPanel,
  useVisualViewportHeight
} from '../useInputCapabilities'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface QueryState {
  matches: boolean
  added: Array<() => void>
  removed: Array<() => void>
  live: Set<() => void>
}

let queryMap: Map<string, QueryState>
let matchMediaMock: ReturnType<typeof vi.fn>

function ensureQuery(query: string): QueryState {
  let state = queryMap.get(query)
  if (!state) {
    state = { matches: false, added: [], removed: [], live: new Set() }
    queryMap.set(query, state)
  }
  return state
}

function setMedia(query: string, matches: boolean): void {
  ensureQuery(query).matches = matches
}

function flipMedia(query: string, matches: boolean): void {
  const state = ensureQuery(query)
  state.matches = matches
  act(() => {
    for (const fn of [...state.live]) fn()
  })
}

interface FakeVisualViewport {
  height: number
  offsetTop: number
  added: Array<{ type: string; fn: EventListener }>
  removed: Array<{ type: string; fn: EventListener }>
  listeners: Map<string, Set<EventListener>>
  addEventListener: (type: string, fn: EventListener) => void
  removeEventListener: (type: string, fn: EventListener) => void
  emit: (type: 'resize' | 'scroll') => void
}

function createFakeVisualViewport(height = 1000, offsetTop = 0): FakeVisualViewport {
  const added: Array<{ type: string; fn: EventListener }> = []
  const removed: Array<{ type: string; fn: EventListener }> = []
  const listeners = new Map<string, Set<EventListener>>()
  return {
    height,
    offsetTop,
    added,
    removed,
    listeners,
    addEventListener(type: string, fn: EventListener) {
      added.push({ type, fn })
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      removed.push({ type, fn })
      listeners.get(type)?.delete(fn)
    },
    emit(type: 'resize' | 'scroll') {
      const set = listeners.get(type)
      if (!set) return
      act(() => {
        for (const fn of [...set]) fn(new Event(type))
      })
    }
  }
}

let container: HTMLDivElement
let root: Root
let origInnerHeightDescriptor: PropertyDescriptor | undefined
let origScrollYDescriptor: PropertyDescriptor | undefined
let origVisualViewportDescriptor: PropertyDescriptor | undefined
let origScrollTo: typeof window.scrollTo
let scrollToMock: ReturnType<typeof vi.fn>

function setWindowHeight(value: number): void {
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value
  })
}

function setWindowScrollY(value: number): void {
  Object.defineProperty(window, 'scrollY', {
    configurable: true,
    writable: true,
    value
  })
}

function setVisualViewport(vv: FakeVisualViewport | undefined): void {
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    writable: true,
    value: vv
  })
}

let capRenders = 0
function CapabilitiesProbe({ tick = 0 }: { tick?: number }): React.JSX.Element {
  capRenders++
  const drawer = useDrawerSidebar()
  const overlay = useOverlaySessionPanel()
  const coarse = useCoarsePointer()
  const noHover = useNoHover()
  return createElement('div', {
    'data-tick': String(tick),
    'data-drawer': String(drawer),
    'data-overlay': String(overlay),
    'data-coarse': String(coarse),
    'data-no-hover': String(noHover)
  })
}

function ViewportProbe(): React.JSX.Element {
  useVisualViewportHeight()
  return createElement('div', { 'data-vv-probe': '' })
}

function readCaps(): { drawer: boolean; overlay: boolean; coarse: boolean; noHover: boolean } {
  const el = container.firstElementChild as HTMLElement
  return {
    drawer: el.getAttribute('data-drawer') === 'true',
    overlay: el.getAttribute('data-overlay') === 'true',
    coarse: el.getAttribute('data-coarse') === 'true',
    noHover: el.getAttribute('data-no-hover') === 'true'
  }
}

const viewportHeightVar = (): string =>
  document.documentElement.style.getPropertyValue('--app-viewport-h')

beforeEach(() => {
  host.web = true
  capRenders = 0
  queryMap = new Map()
  matchMediaMock = vi.fn((query: string) => {
    const state = ensureQuery(query)
    return {
      get matches() {
        return state.matches
      },
      media: query,
      addEventListener: (type: string, fn: () => void) => {
        if (type !== 'change') return
        state.added.push(fn)
        state.live.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type !== 'change') return
        state.removed.push(fn)
        state.live.delete(fn)
      }
    }
  })
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMediaMock
  })

  origInnerHeightDescriptor = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  origScrollYDescriptor = Object.getOwnPropertyDescriptor(window, 'scrollY')
  origVisualViewportDescriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  origScrollTo = window.scrollTo
  scrollToMock = vi.fn()
  window.scrollTo = scrollToMock as unknown as typeof window.scrollTo

  document.documentElement.style.removeProperty('--app-viewport-h')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.documentElement.style.removeProperty('--app-viewport-h')
  delete (window as { matchMedia?: unknown }).matchMedia
  if (origInnerHeightDescriptor) {
    Object.defineProperty(window, 'innerHeight', origInnerHeightDescriptor)
  }
  if (origScrollYDescriptor) {
    Object.defineProperty(window, 'scrollY', origScrollYDescriptor)
  }
  if (origVisualViewportDescriptor) {
    Object.defineProperty(window, 'visualViewport', origVisualViewportDescriptor)
  } else {
    delete (window as { visualViewport?: unknown }).visualViewport
  }
  window.scrollTo = origScrollTo
  vi.restoreAllMocks()
})

describe('useInputCapabilities media queries', () => {
  it('IC-1 reads exact breakpoints and input capabilities, including docked sidebar + overlay panel combo', () => {
    expect(DRAWER_SIDEBAR_QUERY).toBe('(max-width: 959.98px)')
    expect(OVERLAY_SESSION_PANEL_QUERY).toBe('(max-width: 1119.98px)')
    expect(COARSE_POINTER_QUERY).toBe('(pointer: coarse)')
    expect(NO_HOVER_QUERY).toBe('(hover: none)')

    // 960px ≤ w < 1120px: sidebar docked (drawer=false), session panel overlay (overlay=true), coarse=true, noHover=false
    setMedia(DRAWER_SIDEBAR_QUERY, false)
    setMedia(OVERLAY_SESSION_PANEL_QUERY, true)
    setMedia(COARSE_POINTER_QUERY, true)
    setMedia(NO_HOVER_QUERY, false)

    act(() => root.render(createElement(CapabilitiesProbe)))
    expect(readCaps()).toEqual({
      drawer: false,
      overlay: true,
      coarse: true,
      noHover: false
    })

    // Unmount and remount with flipped initial values (e.g. narrow touch screen: all true)
    act(() => root.unmount())
    root = createRoot(container)
    setMedia(DRAWER_SIDEBAR_QUERY, true)
    setMedia(OVERLAY_SESSION_PANEL_QUERY, true)
    setMedia(COARSE_POINTER_QUERY, true)
    setMedia(NO_HOVER_QUERY, true)

    act(() => root.render(createElement(CapabilitiesProbe)))
    expect(readCaps()).toEqual({
      drawer: true,
      overlay: true,
      coarse: true,
      noHover: true
    })
  })

  it('IC-2 updates live on matchMedia change, keeps stable subscriptions across re-renders, and cleans up on unmount', () => {
    const allQueries = [
      DRAWER_SIDEBAR_QUERY,
      OVERLAY_SESSION_PANEL_QUERY,
      COARSE_POINTER_QUERY,
      NO_HOVER_QUERY
    ] as const

    act(() => root.render(createElement(CapabilitiesProbe, { tick: 1 })))
    expect(readCaps()).toEqual({
      drawer: false,
      overlay: false,
      coarse: false,
      noHover: false
    })

    // Each query subscribed exactly once
    for (const q of allQueries) {
      expect(ensureQuery(q).added).toHaveLength(1)
      expect(ensureQuery(q).removed).toHaveLength(0)
    }

    // Re-rendering does not rebuild subscriptions
    act(() => root.render(createElement(CapabilitiesProbe, { tick: 2 })))
    for (const q of allQueries) {
      expect(ensureQuery(q).added).toHaveLength(1)
      expect(ensureQuery(q).removed).toHaveLength(0)
    }

    // false -> true -> false for each of the four hooks
    flipMedia(DRAWER_SIDEBAR_QUERY, true)
    expect(readCaps()).toEqual({ drawer: true, overlay: false, coarse: false, noHover: false })
    flipMedia(DRAWER_SIDEBAR_QUERY, false)
    expect(readCaps().drawer).toBe(false)

    flipMedia(OVERLAY_SESSION_PANEL_QUERY, true)
    expect(readCaps()).toEqual({ drawer: false, overlay: true, coarse: false, noHover: false })
    flipMedia(OVERLAY_SESSION_PANEL_QUERY, false)
    expect(readCaps().overlay).toBe(false)

    flipMedia(COARSE_POINTER_QUERY, true)
    expect(readCaps()).toEqual({ drawer: false, overlay: false, coarse: true, noHover: false })
    flipMedia(COARSE_POINTER_QUERY, false)
    expect(readCaps().coarse).toBe(false)

    flipMedia(NO_HOVER_QUERY, true)
    expect(readCaps()).toEqual({ drawer: false, overlay: false, coarse: false, noHover: true })
    flipMedia(NO_HOVER_QUERY, false)
    expect(readCaps().noHover).toBe(false)

    // Still only 1 subscription per query after all flips
    for (const q of allQueries) {
      expect(ensureQuery(q).added).toHaveLength(1)
      expect(ensureQuery(q).removed).toHaveLength(0)
    }

    // Unmount removes the exact registered listeners
    const rendersBeforeUnmount = capRenders
    act(() => root.unmount())
    for (const q of allQueries) {
      const state = ensureQuery(q)
      expect(state.removed).toHaveLength(1)
      expect(state.removed[0]).toBe(state.added[0])
      expect(state.live.size).toBe(0)
    }

    // Subsequent changes do not trigger updates
    for (const q of allQueries) {
      flipMedia(q, true)
    }
    expect(capRenders).toBe(rendersBeforeUnmount)
    root = createRoot(container)
  })

  it('IC-3 falls back safely to false without throwing when window.matchMedia is undefined', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined
    })

    expect(() => {
      act(() => root.render(createElement(CapabilitiesProbe)))
    }).not.toThrow()
    expect(readCaps()).toEqual({
      drawer: false,
      overlay: false,
      coarse: false,
      noHover: false
    })
  })
})

describe('useVisualViewportHeight', () => {
  it('IC-4 syncs --app-viewport-h on web host when keyboard opens and resets scroll offset only when needed', () => {
    setWindowHeight(1000)
    setWindowScrollY(120)
    const vv = createFakeVisualViewport(600.4, 0)
    setVisualViewport(vv)

    act(() => root.render(createElement(ViewportProbe)))
    expect(viewportHeightVar()).toBe('600px')
    expect(scrollToMock).toHaveBeenCalledTimes(1)
    expect(scrollToMock).toHaveBeenCalledWith(0, 0)

    // scrollY === 0 && offsetTop === 0: updates height without redundant scrollTo
    scrollToMock.mockClear()
    setWindowScrollY(0)
    vv.offsetTop = 0
    vv.height = 599.6
    vv.emit('resize')
    expect(viewportHeightVar()).toBe('600px')
    expect(scrollToMock).not.toHaveBeenCalled()

    // scrollY === 0 && vv.offsetTop !== 0 (iOS Safari visual viewport pan): resets scroll on scroll event
    vv.offsetTop = 40
    vv.emit('scroll')
    expect(viewportHeightVar()).toBe('600px')
    expect(scrollToMock).toHaveBeenCalledTimes(1)
    expect(scrollToMock).toHaveBeenCalledWith(0, 0)
  })

  it('IC-5 respects the 80px threshold boundary and clears --app-viewport-h when keyboard dismisses', () => {
    setWindowHeight(1000)
    setWindowScrollY(0)
    const vv = createFakeVisualViewport(920, 0) // diff === 80
    setVisualViewport(vv)

    act(() => root.render(createElement(ViewportProbe)))
    expect(viewportHeightVar()).toBe('')

    // diff === 81 -> sets --app-viewport-h
    vv.height = 919
    vv.emit('resize')
    expect(viewportHeightVar()).toBe('919px')

    // back to diff === 80 -> clears --app-viewport-h
    vv.height = 920
    vv.emit('resize')
    expect(viewportHeightVar()).toBe('')

    // keyboard opens fully -> sets --app-viewport-h, then recovers to 980 -> removes --app-viewport-h
    vv.height = 600
    vv.emit('resize')
    expect(viewportHeightVar()).toBe('600px')

    vv.height = 980
    vv.emit('resize')
    expect(viewportHeightVar()).toBe('')
  })

  it('IC-6 removes --app-viewport-h and unregisters resize/scroll listeners on unmount while keyboard is open', () => {
    setWindowHeight(1000)
    setWindowScrollY(0)
    const vv = createFakeVisualViewport(600, 0)
    setVisualViewport(vv)

    act(() => root.render(createElement(ViewportProbe)))
    expect(viewportHeightVar()).toBe('600px')
    expect(vv.added.map((entry) => entry.type)).toEqual(['resize', 'scroll'])

    act(() => root.unmount())
    expect(viewportHeightVar()).toBe('')
    expect(vv.removed).toHaveLength(2)
    for (const added of vv.added) {
      expect(
        vv.removed.some((removed) => removed.type === added.type && removed.fn === added.fn)
      ).toBe(true)
    }
    expect(vv.listeners.get('resize')?.size ?? 0).toBe(0)
    expect(vv.listeners.get('scroll')?.size ?? 0).toBe(0)

    // Subsequent events do not re-apply the variable
    vv.emit('resize')
    vv.emit('scroll')
    expect(viewportHeightVar()).toBe('')
    root = createRoot(container)
  })

  it('IC-7 isolates non-web (desktop) host and degrades safely when window.visualViewport is undefined', () => {
    // ① Desktop host (isWebHost = false)
    host.web = false
    setWindowHeight(1000)
    setWindowScrollY(100)
    const vv = createFakeVisualViewport(600, 40)
    setVisualViewport(vv)

    act(() => root.render(createElement(ViewportProbe)))
    expect(viewportHeightVar()).toBe('')
    expect(vv.added).toHaveLength(0)
    expect(scrollToMock).not.toHaveBeenCalled()

    // ② Web host with undefined visualViewport
    act(() => root.unmount())
    root = createRoot(container)
    host.web = true
    setVisualViewport(undefined)

    expect(() => {
      act(() => root.render(createElement(ViewportProbe)))
      act(() => root.unmount())
    }).not.toThrow()
    expect(viewportHeightVar()).toBe('')
    expect(scrollToMock).not.toHaveBeenCalled()
    root = createRoot(container)
  })
})
