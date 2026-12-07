// @vitest-environment jsdom
/**
 * 会话面板浮层态（panel/SessionPanel.tsx，jsdom）。
 *
 *   SP-1 overlay={true} 浮层渲染与无拖拽手柄
 *   SP-2 点击遮罩仅关闭当前会话面板（不影响其他会话）
 *   SP-3 点击面板内部内容不关闭浮层
 *   SP-4 缺省 / overlay={false} 并排态回归与触屏调宽（含鼠标双触发防护）
 *   SP-5 未打开或无会话边界 & 动态切换 overlay 保持当前激活工具
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ChatApi } from '@shuvix/chat-protocol/chatApi'
import type { TaskInfo } from '@shuvix/chat-protocol/types/task'
import { ChatHostProvider, setChatApi, useBgTaskStore } from '@shuvix/chat-ui'
import { SessionPanel } from './SessionPanel'
import { SESSION_PANEL_MIN_W, useSessionPanelStore } from './sessionPanelStore'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const HOST = {
  appearance: { theme: 'light', darkTheme: 'd', lightTheme: 'l', fontSize: 14, focusMode: false },
  models: {
    activeProvider: '',
    activeModel: '',
    setActiveProvider: () => {},
    setActiveModel: () => {}
  },
  interactiveFigures: true
}

function makeHostApi(): ChatApi {
  return {
    events: { subscribe: () => () => {} },
    artifact: {
      list: vi.fn(async () => []),
      read: vi.fn(async () => ({ name: '', title: '', content: '' }))
    },
    app: {}
  } as unknown as ChatApi
}

function makePointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: {
    pointerId: number
    pointerType?: string
    button?: number
    buttons?: number
    clientX?: number
    clientY?: number
  }
): MouseEvent {
  const e = new MouseEvent(type, {
    button: init.button ?? 0,
    buttons: init.buttons ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    bubbles: true,
    cancelable: true
  })
  Object.defineProperty(e, 'pointerId', { value: init.pointerId })
  Object.defineProperty(e, 'pointerType', { value: init.pointerType ?? 'touch' })
  return e
}

function makeRunningTask(sessionId: string): TaskInfo {
  return {
    taskId: `t-${sessionId}`,
    sessionId,
    title: 'build',
    status: 'running',
    detached: true,
    startedAt: 1,
    endedAt: null,
    kind: 'bash',
    subject: {
      kind: 'bash',
      command: 'make',
      cwd: '/w',
      pid: 1,
      logPath: '/logs/t.log',
      exitCode: null,
      signal: null,
      logCapped: false
    }
  }
}

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function renderPanel(props: { sessionId: string | null; overlay?: boolean }): Promise<void> {
  const HostProvider = ChatHostProvider as unknown as (p: {
    value: typeof HOST
    children?: ReactNode
  }) => React.JSX.Element
  act(() => {
    root.render(
      createElement(
        HostProvider,
        { value: HOST },
        createElement(SessionPanel, {
          sessionId: props.sessionId,
          ...(props.overlay !== undefined ? { overlay: props.overlay } : {}),
          filesContent: createElement('div', { 'data-files-stub': '' }, 'FILES_BODY')
        })
      )
    )
  })
  await flush()
}

const panelEl = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-session-panel]')
const overlayPanelEl = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-session-panel][data-session-panel-overlay]')
const backdropEl = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-session-panel-backdrop]')
const resizeHandleEl = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('.cursor-col-resize')
const filesStubEl = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-files-stub]')
const dragOverlays = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[data-panel-drag-overlay]')
]

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  setChatApi(makeHostApi())
  useSessionPanelStore.setState({ openBySession: {}, width: SESSION_PANEL_MIN_W })
  useBgTaskStore.setState({ tasks: {} })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  // 清理可能残留的拖拽遮罩
  window.dispatchEvent(new MouseEvent('mouseup', { button: 0 }))
  window.dispatchEvent(new Event('blur'))
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  document.body.removeAttribute('style')
})

describe('SessionPanel overlay mode', () => {
  it('SP-1 renders overlay panel with backdrop, no inline width, and no resize handle', async () => {
    useSessionPanelStore.getState().show('s1', 'files')
    useSessionPanelStore.getState().setWidth(320)

    await renderPanel({ sessionId: 's1', overlay: true })

    const panel = overlayPanelEl()
    expect(panel).not.toBeNull()
    expect(backdropEl()).not.toBeNull()
    expect(panel!.style.width).toBe('')
    expect(resizeHandleEl()).toBeNull()
    expect(filesStubEl()).not.toBeNull()
  })

  it('SP-2 clicking backdrop closes only the current session panel without affecting other sessions', async () => {
    useSessionPanelStore.getState().show('s1', 'files')
    useSessionPanelStore.getState().show('s2', 'files')

    await renderPanel({ sessionId: 's1', overlay: true })
    expect(panelEl()).not.toBeNull()
    expect(backdropEl()).not.toBeNull()

    act(() => {
      backdropEl()!.click()
    })

    expect(useSessionPanelStore.getState().openBySession.s1).toBeNull()
    expect(useSessionPanelStore.getState().openBySession.s2).toBe('files')
    expect(panelEl()).toBeNull()
    expect(backdropEl()).toBeNull()
  })

  it('SP-3 clicking inside panel content does not close the overlay', async () => {
    useSessionPanelStore.getState().show('s1', 'files')

    await renderPanel({ sessionId: 's1', overlay: true })
    expect(filesStubEl()).not.toBeNull()

    act(() => {
      filesStubEl()!.click()
    })

    expect(useSessionPanelStore.getState().openBySession.s1).toBe('files')
    expect(overlayPanelEl()).not.toBeNull()
    expect(backdropEl()).not.toBeNull()
  })

  it('SP-4 default/false side-by-side mode renders inline width and resize handle supporting touch drag without mouse double-trigger', async () => {
    useSessionPanelStore.getState().show('s1', 'files')
    useSessionPanelStore.getState().setWidth(280)

    // Default (omitted overlay)
    await renderPanel({ sessionId: 's1' })
    expect(backdropEl()).toBeNull()
    expect(overlayPanelEl()).toBeNull()
    expect(panelEl()).not.toBeNull()
    expect(panelEl()!.hasAttribute('data-session-panel-overlay')).toBe(false)
    expect(panelEl()!.style.width).toBe('280px')
    expect(resizeHandleEl()).not.toBeNull()

    // Explicit overlay={false}
    await renderPanel({ sessionId: 's1', overlay: false })
    expect(backdropEl()).toBeNull()
    expect(panelEl()!.hasAttribute('data-session-panel-overlay')).toBe(false)
    expect(panelEl()!.style.width).toBe('280px')

    // Touch drag left increases width (panel is on the right side, delta < 0 widens)
    const handle = resizeHandleEl()!
    act(() => {
      handle.dispatchEvent(
        makePointerEvent('pointerdown', {
          pointerId: 3,
          pointerType: 'touch',
          button: 0,
          buttons: 1,
          clientX: 300,
          clientY: 100
        })
      )
    })
    expect(dragOverlays()).toHaveLength(1)

    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointermove', {
          pointerId: 3,
          pointerType: 'touch',
          buttons: 0,
          clientX: 240,
          clientY: 100
        })
      )
    })
    expect(useSessionPanelStore.getState().width).toBe(340)
    expect(panelEl()!.style.width).toBe('340px')

    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointerup', {
          pointerId: 3,
          pointerType: 'touch',
          button: 0,
          buttons: 0,
          clientX: 240,
          clientY: 100
        })
      )
    })
    expect(dragOverlays()).toHaveLength(0)

    // Mouse pointerdown followed by mousedown must not double-trigger drag overlays
    act(() => {
      handle.dispatchEvent(
        makePointerEvent('pointerdown', {
          pointerId: 1,
          pointerType: 'mouse',
          button: 0,
          buttons: 1,
          clientX: 300,
          clientY: 100
        })
      )
      handle.dispatchEvent(
        new MouseEvent('mousedown', {
          button: 0,
          buttons: 1,
          clientX: 300,
          clientY: 100,
          bubbles: true,
          cancelable: true
        })
      )
    })
    expect(dragOverlays()).toHaveLength(1)

    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 280, clientY: 100, buttons: 1 }))
    })
    expect(useSessionPanelStore.getState().width).toBe(360)

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0 }))
    })
    expect(dragOverlays()).toHaveLength(0)
  })

  it('SP-5 renders nothing when closed or sessionId is null, and preserves active tool across overlay toggles', async () => {
    // ① Closed session with overlay={true}
    await renderPanel({ sessionId: 's1', overlay: true })
    expect(panelEl()).toBeNull()
    expect(backdropEl()).toBeNull()

    // ① Null sessionId with overlay={true}
    act(() => {
      useSessionPanelStore.getState().show('s1', 'files')
    })
    await renderPanel({ sessionId: null, overlay: true })
    expect(panelEl()).toBeNull()
    expect(backdropEl()).toBeNull()

    // ② Dynamic overlay toggle false -> true -> false preserves active tool ('tasks')
    act(() => {
      useBgTaskStore.getState().upsert(makeRunningTask('s1'))
      useSessionPanelStore.getState().show('s1', 'tasks')
      useSessionPanelStore.getState().setWidth(300)
    })

    const isPaneVisible = (el: HTMLElement | null): boolean =>
      !!el && el.style.visibility !== 'hidden'

    await renderPanel({ sessionId: 's1', overlay: false })
    expect(backdropEl()).toBeNull()
    expect(resizeHandleEl()).not.toBeNull()
    expect(panelEl()!.style.width).toBe('300px')
    expect(isPaneVisible(filesStubEl()!.parentElement)).toBe(false)
    expect(isPaneVisible(filesStubEl()!.parentElement!.nextElementSibling as HTMLElement)).toBe(
      true
    )

    await renderPanel({ sessionId: 's1', overlay: true })
    expect(backdropEl()).not.toBeNull()
    expect(resizeHandleEl()).toBeNull()
    expect(overlayPanelEl()).not.toBeNull()
    expect(panelEl()!.style.width).toBe('')
    expect(useSessionPanelStore.getState().openBySession.s1).toBe('tasks')
    expect(isPaneVisible(filesStubEl()!.parentElement)).toBe(false)
    expect(isPaneVisible(filesStubEl()!.parentElement!.nextElementSibling as HTMLElement)).toBe(
      true
    )

    await renderPanel({ sessionId: 's1', overlay: false })
    expect(backdropEl()).toBeNull()
    expect(resizeHandleEl()).not.toBeNull()
    expect(overlayPanelEl()).toBeNull()
    expect(panelEl()!.style.width).toBe('300px')
    expect(useSessionPanelStore.getState().openBySession.s1).toBe('tasks')
    expect(isPaneVisible(filesStubEl()!.parentElement)).toBe(false)
    expect(isPaneVisible(filesStubEl()!.parentElement!.nextElementSibling as HTMLElement)).toBe(
      true
    )
  })
})
