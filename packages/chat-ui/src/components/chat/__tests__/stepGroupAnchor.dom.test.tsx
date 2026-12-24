// @vitest-environment jsdom
/**
 * `StepGroup` 在 Virtuoso 虚拟列表中的滚动锚定回归（jsdom）：
 *
 *  - SG-ANCH-1 视口内收起抵消 Virtuoso 滚动补偿，行顶原地不动；
 *  - SG-ANCH-2 收起前相对顶贴上沿/滚出上沿（-80 / 0 / 5）时，收起后落回距顶 12px；
 *  - SG-ANCH-3 展开时钉住展开前相对顶（含负值，不做 12px 钳制）；
 *  - SG-ANCH-4 不在 `[data-virtuoso-scroller]` 内时正常展开/收起且不启动锚定；
 *  - SG-ANCH-5 wheel / touchstart / pointerdown / keydown 主动交互后停止延迟纠正；
 *  - SG-ANCH-6 4 帧窗口耗尽自停，以及 StepGroup 卸载（scroller 仍 connected）后停止纠正；
 *  - SG-ANCH-7 快速连续切换时新锚点顶掉旧锚点，不在新旧目标间拉扯；
 *  - SG-ANCH-8 无 ResizeObserver 降级仍立即纠正，以及 `abs(delta) <= 0.5` 亚像素阈值不写 scrollTop。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { useChatStore } from '../../../stores/chatStore'
import { resetStore, toolBlock } from '../../../__tests__/support/views'
import { StepGroup } from '../StepGroup'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const SCROLLER_SCREEN_TOP = 80
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' }
}
const BLOCKS = [
  toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
  toolBlock('r2', 'read', { path: 'b.ts' }, { result: 'ok' }),
  toolBlock('r3', 'read', { path: 'c.ts' }, { result: 'ok' })
]

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly observe = vi.fn()
  readonly unobserve = vi.fn()
  readonly disconnect = vi.fn()

  constructor(readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this)
  }
}

let outer: HTMLDivElement
let host: HTMLDivElement
let root: Root
let mounted = false

let scrollTopVal = 1000
let groupScreenTop = SCROLLER_SCREEN_TOP + 150
let scrollTopSet: ReturnType<typeof vi.fn<(v: number) => void>>
let scrollIntoViewMock: ReturnType<typeof vi.fn>

const pendingRaf = new Map<number, FrameRequestCallback>()
let nextRafId = 1
let mockRaf: ReturnType<typeof vi.fn>
let mockCancel: ReturnType<typeof vi.fn>

const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

function makeRect(top: number): DOMRect {
  return {
    top,
    bottom: top + 40,
    left: 0,
    right: 800,
    width: 800,
    height: 40,
    x: 0,
    y: top,
    toJSON: () => ({})
  }
}

function flushOneFrame(): void {
  const batch = [...pendingRaf.entries()]
  for (const [id] of batch) pendingRaf.delete(id)
  act(() => {
    for (const [, cb] of batch) cb(0)
  })
}

function flushAllRaf(): void {
  act(() => {
    for (let round = 0; round < 10 && pendingRaf.size > 0; round++) {
      const batch = [...pendingRaf.entries()]
      for (const [id] of batch) pendingRaf.delete(id)
      for (const [, cb] of batch) cb(0)
    }
  })
}

function scrollerEl(): HTMLElement {
  const el = host.querySelector<HTMLElement>('[data-virtuoso-scroller]')
  expect(el).not.toBeNull()
  return el!
}

function groupRoot(): HTMLElement {
  const el = host.querySelector<HTMLElement>('[data-step-group]')
  expect(el).not.toBeNull()
  return el!
}

function headerButton(): HTMLButtonElement {
  return groupRoot().querySelector<HTMLButtonElement>(':scope > button')!
}

function relativeTop(): number {
  return groupRoot().getBoundingClientRect().top - scrollerEl().getBoundingClientRect().top
}

function clickHeader(): void {
  act(() => {
    headerButton().click()
  })
}

function setRawPosition(relTop: number, nextScrollTop: number): void {
  groupScreenTop = SCROLLER_SCREEN_TOP + relTop
  scrollTopVal = nextScrollTop
}

function renderInVirtuoso(show: boolean): void {
  act(() => {
    root.render(
      <div data-virtuoso-scroller="">
        <div data-testid="virtuoso-item-list">
          <div data-index="0">{show ? <StepGroup blocks={BLOCKS} /> : null}</div>
        </div>
      </div>
    )
  })
}

function installVirtuosoGeometry(): void {
  const scroller = scrollerEl()
  const group = groupRoot()
  vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() =>
    makeRect(SCROLLER_SCREEN_TOP)
  )
  vi.spyOn(group, 'getBoundingClientRect').mockImplementation(() => makeRect(groupScreenTop))
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => scrollTopVal,
    set: (v: number) => {
      scrollTopSet(v)
      const d = v - scrollTopVal
      scrollTopVal = v
      groupScreenTop -= d
    }
  })
}

function mountVirtuoso(show = true): void {
  renderInVirtuoso(show)
  installVirtuosoGeometry()
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  resetStore(SID)
  useChatStore.setState({ toolPresentations: PRESENTATIONS })

  scrollTopVal = 1000
  groupScreenTop = SCROLLER_SCREEN_TOP + 150
  scrollTopSet = vi.fn()
  FakeResizeObserver.instances = []

  pendingRaf.clear()
  nextRafId = 1
  mockRaf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextRafId++
    pendingRaf.set(id, cb)
    return id
  })
  mockCancel = vi.fn((id: number) => {
    pendingRaf.delete(id)
  })
  vi.stubGlobal('requestAnimationFrame', mockRaf)
  vi.stubGlobal('cancelAnimationFrame', mockCancel)
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)

  scrollIntoViewMock = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: scrollIntoViewMock
  })

  outer = document.createElement('div')
  host = document.createElement('div')
  outer.appendChild(host)
  document.body.appendChild(outer)
  root = createRoot(host)
  mounted = true
})

afterEach(() => {
  if (mounted) {
    act(() => root.unmount())
    mounted = false
  }
  outer.remove()
  pendingRaf.clear()

  vi.restoreAllMocks()
  vi.unstubAllGlobals()

  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView)
  } else {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
  if (originalResizeObserver) {
    Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver)
  } else {
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
  }
})

describe('StepGroup —— Virtuoso 滚动锚定（SG-ANCH）', () => {
  it('SG-ANCH-1 视口内（相对顶 150）收起抵消 Virtuoso 跳动原地不动', () => {
    mountVirtuoso()
    clickHeader()
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')
    flushAllRaf()

    mockRaf.mockClear()
    mockCancel.mockClear()
    scrollTopSet.mockClear()
    setRawPosition(150, 1000)
    outer.addEventListener(
      'click',
      () => {
        scrollTopVal = 680
        groupScreenTop = SCROLLER_SCREEN_TOP + 470
      },
      { once: true }
    )

    clickHeader()
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    flushAllRaf()

    expect(relativeTop()).toBe(150)
    expect(scrollTopVal).toBe(1000)
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })

  it.each([-80, 0, 5])(
    'SG-ANCH-2 收起前相对顶为 %i（贴上沿/滚出上沿）时收起后落回距顶 12px',
    (beforeTop) => {
      mountVirtuoso()
      clickHeader()
      flushAllRaf()

      setRawPosition(beforeTop, 1230)
      clickHeader()
      expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
      flushAllRaf()

      expect(relativeTop()).toBe(12)
      expect(scrollTopVal).toBe(1230 + (beforeTop - 12))
      expect(scrollIntoViewMock).not.toHaveBeenCalled()
    }
  )

  it.each([200, -30])(
    'SG-ANCH-3 收起态点击展开（beforeTop=%i）顶边保持展开前位置不做钳制',
    (beforeTop) => {
      mountVirtuoso()
      expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
      setRawPosition(beforeTop, 500)

      outer.addEventListener(
        'click',
        () => {
          scrollTopVal = 1050
          groupScreenTop -= 550
        },
        { once: true }
      )

      clickHeader()
      expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')
      flushAllRaf()

      expect(relativeTop()).toBe(beforeTop)
      expect(scrollTopVal).toBe(500)
      expect(scrollIntoViewMock).not.toHaveBeenCalled()
    }
  )

  it('SG-ANCH-4 不在 [data-virtuoso-scroller] 内时正常展开/收起且不启动锚定', () => {
    let outerScrollTop = 640
    const outerScrollSet = vi.fn()
    Object.defineProperty(outer, 'scrollTop', {
      configurable: true,
      get: () => outerScrollTop,
      set: (v: number) => {
        outerScrollSet(v)
        outerScrollTop = v
      }
    })

    act(() => {
      root.render(<StepGroup blocks={BLOCKS} />)
    })

    clickHeader()
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')
    clickHeader()
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')

    expect(outerScrollTop).toBe(640)
    expect(outerScrollSet).not.toHaveBeenCalled()
    expect(pendingRaf.size).toBe(0)
    expect(FakeResizeObserver.instances).toHaveLength(0)
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })

  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])(
    'SG-ANCH-5 用户派发 %s 后停止延迟纠正（正对照先行验证纠正链路有效）',
    (type) => {
      mountVirtuoso()
      clickHeader()
      flushAllRaf()

      setRawPosition(150, 1000)
      clickHeader()
      expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
      expect(pendingRaf.size).toBeGreaterThan(0)
      const activeRo = FakeResizeObserver.instances.at(-1)!
      expect(activeRo).toBeDefined()

      // 正对照：漂移 150px 后手动跑一帧 rAF，顶边被拉回 150
      groupScreenTop = SCROLLER_SCREEN_TOP + 300
      act(() => flushOneFrame())
      expect(relativeTop()).toBe(150)
      expect(pendingRaf.size).toBeGreaterThan(0)

      // 停止路径：再次纯闭包制造漂移后派发交互事件
      groupScreenTop = SCROLLER_SCREEN_TOP + 300
      const stoppedScrollTop = scrollTopVal
      act(() => {
        scrollerEl().dispatchEvent(new Event(type, { bubbles: true }))
      })

      expect(pendingRaf.size).toBe(0)
      expect(activeRo.disconnect).toHaveBeenCalled()
      flushAllRaf()
      expect(relativeTop()).toBe(300)
      expect(scrollTopVal).toBe(stoppedScrollTop)
    }
  )

  it('SG-ANCH-6a 4 帧窗口耗尽后自停并断开 ResizeObserver', () => {
    mountVirtuoso()
    clickHeader()
    expect(pendingRaf.size).toBeGreaterThan(0)
    const activeRo = FakeResizeObserver.instances.at(-1)!

    for (let i = 0; i < 4; i++) {
      expect(pendingRaf.size).toBeGreaterThan(0)
      flushOneFrame()
    }

    expect(pendingRaf.size).toBe(0)
    expect(activeRo.disconnect).toHaveBeenCalled()
  })

  it('SG-ANCH-6b StepGroup 卸载（scroller 仍保持 connected）后停止纠正', () => {
    mountVirtuoso()
    const scroller = scrollerEl()
    expect(scroller.isConnected).toBe(true)

    clickHeader()
    expect(pendingRaf.size).toBeGreaterThan(0)
    const activeRo = FakeResizeObserver.instances.at(-1)!

    renderInVirtuoso(false)

    expect(scroller.isConnected).toBe(true)
    expect(pendingRaf.size).toBe(0)
    expect(activeRo.disconnect).toHaveBeenCalled()

    const stoppedScrollTop = scrollTopVal
    setRawPosition(480, stoppedScrollTop)
    flushAllRaf()
    expect(scrollTopVal).toBe(stoppedScrollTop)
    expect(host.querySelector('[data-step-group]')).toBeNull()
  })

  it('SG-ANCH-7 快速连续切换（收起→未 flush 就展开）时新锚点顶掉旧锚点', () => {
    mountVirtuoso()
    clickHeader()
    flushAllRaf()

    setRawPosition(150, 1000)
    clickHeader()
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(pendingRaf.size).toBe(1)

    // 不 flush 直接把行顶挪到 400 再展开：第二次锚点应捕获 400 并取消第一次的 rAF
    setRawPosition(400, 1000)
    clickHeader()
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')
    expect(pendingRaf.size).toBe(1)
    expect(mockCancel).toHaveBeenCalled()

    flushAllRaf()
    expect(relativeTop()).toBe(400)
    expect(pendingRaf.size).toBe(0)
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })

  it('SG-ANCH-8a 无 ResizeObserver 时降级仍不抛错且 layout 立即纠正生效', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    mountVirtuoso()

    clickHeader()
    flushAllRaf()
    expect(FakeResizeObserver.instances).toHaveLength(0)

    setRawPosition(-80, 1230)
    clickHeader()
    flushAllRaf()

    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(relativeTop()).toBe(12)
    expect(scrollTopVal).toBe(1138)
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })

  it('SG-ANCH-8b 偏移 0.3px 在亚像素阈值内，不写 scrollTop', () => {
    mountVirtuoso()
    clickHeader()
    flushAllRaf()

    setRawPosition(150, 1000)
    scrollTopSet.mockClear()
    outer.addEventListener(
      'click',
      () => {
        groupScreenTop = SCROLLER_SCREEN_TOP + 150.3
      },
      { once: true }
    )

    clickHeader()
    flushAllRaf()

    expect(scrollTopSet).not.toHaveBeenCalled()
    expect(scrollTopVal).toBe(1000)
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })
})
