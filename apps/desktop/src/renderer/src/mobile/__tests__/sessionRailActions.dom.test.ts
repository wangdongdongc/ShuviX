// @vitest-environment jsdom
/**
 * 竖向控制轨会话操作共享数据源、胶囊组件与原生桥接契约（jsdom）。
 *
 * A. sessionRailActions.tsx
 *   SR-01  sessionRailActionKindOfId 映射 4 个固定 ID，未知/空/非会话 ID 返回 null
 *   SR-02  useSessionRailItems 显隐与固定顺序矩阵 + 固定 SF Symbol 与文案键
 *   SR-03  useSessionRailItems 门控边界（enabled=false / sessionId=null / includeTools=false 不拉 artifact.list）
 *   SR-04  useSessionRailItems 激活态映射（activeTool 仅高亮对应工具项，config 无激活态）
 *   SR-05  toNativeSessionRailGroup 转换契约（空数组 null；非空无损映射 zone:'bottom'）
 *   SR-06  SessionRailCapsule DOM 契约（空 null、顺序、data-session-rail-action、aria-label/title、badge>0 & 99+、点击回调）
 *   SR-07  动态变化与降级边界（直属子会话产物 + artifacts.changed 消失；任务完成去徽标/清空消失；artifact.list reject 与缺失降级）
 *   SR-08  i18n 三语（en / zh / ja）一致性（label / HTML aria-label / 原生 accessibilityLabel）
 *
 * B. useVerticalBarEdge.ts / nativeRailBridge.ts / VerticalRail.tsx
 *   NR-01  useVerticalBarEdge 读取 dataset.verticalBarEdge 并在 shuvix-layout-metrics 事件后响应式更新
 *   NR-02  nativeRailBridge 优先级所有权栈（10 / 20）与 useSuppressNativeVerticalRail(true) 临时抑制
 *   NR-03  shuvixNativeRailAction 对象/JSON 字符串容错与 window.__shuvixSetNativeVerticalRail 缺失保护
 *   NR-04  VerticalRail HTML 回退与原生模式（data-native-rail / aria-hidden / visibility / pointer-events）切换
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useEffect, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SessionArtifact } from '@shuvix/chat-protocol/artifacts'
import type { ChatApi } from '@shuvix/chat-protocol/chatApi'
import type { TaskInfo } from '@shuvix/chat-protocol/types/task'
import { setChatApi, useBgTaskStore, useChatStore } from '@shuvix/chat-ui'
import type { SessionPanelTool } from '@shuvix/app-shell'
import { SessionRailCapsule } from '../SessionRailCapsule'
import {
  sessionRailActionKindOfId,
  toNativeSessionRailGroup,
  useSessionRailItems,
  type SessionRailActionKind,
  type SessionRailItem,
  type UseSessionRailItemsOptions
} from '../sessionRailActions'
import { useVerticalBarEdge, type VerticalBarEdge } from '../useVerticalBarEdge'
import {
  useNativeVerticalRail,
  useSuppressNativeVerticalRail,
  type NativeRailActionDetail,
  type NativeRailSpec
} from '../nativeRailBridge'
import { VerticalRail, type ActiveVerticalBarEdge, type VerticalRailProps } from '../VerticalRail'

const VerticalRailEl = VerticalRail as (
  props: Omit<VerticalRailProps, 'children'> & { children?: ReactNode }
) => React.JSX.Element

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface NativeRailWindow extends Window {
  __shuvixSetNativeVerticalRail?: (spec: NativeRailSpec) => void
}

const nativeWindow = window as unknown as NativeRailWindow

const LOCALES = { en, zh, ja } as const
type Lang = keyof typeof LOCALES

let container: HTMLDivElement
let root: Root | null = null
let sidSeq = 0
let eventListeners: Set<(event: AppEvent) => void>
let artifactResponses: Map<string, () => Promise<SessionArtifact[]>>
let artifactListMock: ReturnType<
  typeof vi.fn<(p: { sessionId: string }) => Promise<SessionArtifact[]>>
>

function nextSid(prefix = 'sr'): string {
  sidSeq += 1
  return `${prefix}-${sidSeq}`
}

function makeArtifact(sessionId: string, name: string): SessionArtifact {
  return {
    sessionId,
    name,
    title: name,
    path: `/artifacts/${sessionId}/${name}`,
    versions: 1,
    updatedAt: 1000
  }
}

function makeTask(sessionId: string, taskId: string, running: boolean): TaskInfo {
  return {
    taskId,
    kind: 'bash',
    sessionId,
    title: `task-${taskId}`,
    status: running ? 'running' : 'done',
    detached: true,
    startedAt: 1000,
    endedAt: running ? null : 2000,
    subject: {
      kind: 'bash',
      command: 'echo ok',
      cwd: '/tmp',
      pid: 123,
      logPath: `/tmp/${taskId}.log`,
      exitCode: running ? null : 0,
      signal: null,
      logCapped: false
    }
  }
}

function installHostApi(options: { withArtifact?: boolean } = {}): void {
  const { withArtifact = true } = options
  const api = {
    app: { platform: 'darwin' },
    events: {
      subscribe: (cb: (event: AppEvent) => void) => {
        eventListeners.add(cb)
        return () => {
          eventListeners.delete(cb)
        }
      }
    },
    ...(withArtifact
      ? {
          artifact: {
            list: artifactListMock,
            read: vi.fn(async () => null)
          }
        }
      : {})
  } as unknown as ChatApi
  setChatApi(api)
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }
  })
}

async function emitAppEvent(event: AppEvent): Promise<void> {
  act(() => {
    for (const cb of [...eventListeners]) cb(event)
  })
  await flush()
}

function setLayoutDataset(patch: {
  verticalBarEdge?: string | null
  nativeVerticalRail?: string | null
}): void {
  if ('verticalBarEdge' in patch) {
    if (patch.verticalBarEdge === null || patch.verticalBarEdge === undefined) {
      delete document.documentElement.dataset.verticalBarEdge
    } else {
      document.documentElement.dataset.verticalBarEdge = patch.verticalBarEdge
    }
  }
  if ('nativeVerticalRail' in patch) {
    if (patch.nativeVerticalRail === null || patch.nativeVerticalRail === undefined) {
      delete document.documentElement.dataset.nativeVerticalRail
    } else {
      document.documentElement.dataset.nativeVerticalRail = patch.nativeVerticalRail
    }
  }
  act(() => {
    window.dispatchEvent(new Event('shuvix-layout-metrics'))
  })
}

function render(node: ReactNode): void {
  if (!root) root = createRoot(container)
  act(() => {
    root!.render(node)
  })
}

function unmount(): void {
  if (!root) return
  act(() => {
    root!.unmount()
  })
  root = null
}

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      resources: {
        en: { translation: en },
        zh: { translation: zh },
        ja: { translation: ja }
      },
      interpolation: { escapeValue: false }
    })
  } else {
    for (const [lang, bundle] of Object.entries(LOCALES)) {
      if (!i18n.hasResourceBundle(lang, 'translation')) {
        i18n.addResourceBundle(lang, 'translation', bundle, true, true)
      }
    }
  }
})

beforeEach(async () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  eventListeners = new Set()
  artifactResponses = new Map()
  artifactListMock = vi.fn(({ sessionId }: { sessionId: string }) => {
    const responder = artifactResponses.get(sessionId)
    return responder ? responder() : Promise.resolve([])
  })
  installHostApi({ withArtifact: true })
  useBgTaskStore.getState().replaceAll([])
  useChatStore.setState({ activeSessionId: null, sessions: [] })
  delete document.documentElement.dataset.verticalBarEdge
  delete document.documentElement.dataset.nativeVerticalRail
  delete document.documentElement.dataset.topTrailingOnlyStatusBar
  delete nativeWindow.__shuvixSetNativeVerticalRail
  if (i18n.language !== 'en') {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})

afterEach(() => {
  unmount()
  container.remove()
  useBgTaskStore.getState().replaceAll([])
  useChatStore.setState({ activeSessionId: null, sessions: [] })
  delete document.documentElement.dataset.verticalBarEdge
  delete document.documentElement.dataset.nativeVerticalRail
  delete document.documentElement.dataset.topTrailingOnlyStatusBar
  delete nativeWindow.__shuvixSetNativeVerticalRail
})

// ── A. 共享数据源与胶囊契约（sessionRailActions.tsx） ──────────────────────

describe('sessionRailActions: data source & capsule contract', () => {
  it('SR-01 maps the 4 fixed session rail IDs and returns null for unknown/empty/non-session IDs', () => {
    expect(sessionRailActionKindOfId('session-files')).toBe('files')
    expect(sessionRailActionKindOfId('session-artifacts')).toBe('artifacts')
    expect(sessionRailActionKindOfId('session-tasks')).toBe('tasks')
    expect(sessionRailActionKindOfId('session-config')).toBe('config')

    expect(sessionRailActionKindOfId('desktop-sidebar')).toBeNull()
    expect(sessionRailActionKindOfId('desktop-terminal')).toBeNull()
    expect(sessionRailActionKindOfId('chat-back')).toBeNull()
    expect(sessionRailActionKindOfId('')).toBeNull()
    expect(sessionRailActionKindOfId('session-unknown')).toBeNull()
    expect(sessionRailActionKindOfId('files')).toBeNull()
  })

  it('SR-02 computes visibility, fixed order, SF symbols, badges, and i18n labels across the state matrix', async () => {
    const capture: { current: SessionRailItem[] } = { current: [] }
    function Probe(props: UseSessionRailItemsOptions): null {
      const items = useSessionRailItems(props)
      useEffect(() => {
        capture.current = items
      })
      return null
    }

    const cases: Array<{
      label: string
      artifacts: number
      tasks: number
      running: number
      expectedKinds: SessionRailActionKind[]
      expectedTaskBadge?: number
    }> = [
      { label: '(0,0,0)', artifacts: 0, tasks: 0, running: 0, expectedKinds: ['files', 'config'] },
      {
        label: '(2,0,0)',
        artifacts: 2,
        tasks: 0,
        running: 0,
        expectedKinds: ['files', 'artifacts', 'config']
      },
      {
        label: '(0,3,2)',
        artifacts: 0,
        tasks: 3,
        running: 2,
        expectedKinds: ['files', 'tasks', 'config'],
        expectedTaskBadge: 2
      },
      {
        label: '(0,3,0)',
        artifacts: 0,
        tasks: 3,
        running: 0,
        expectedKinds: ['files', 'tasks', 'config'],
        expectedTaskBadge: undefined
      },
      {
        label: '(1,2,1)',
        artifacts: 1,
        tasks: 2,
        running: 1,
        expectedKinds: ['files', 'artifacts', 'tasks', 'config'],
        expectedTaskBadge: 1
      }
    ]

    for (const c of cases) {
      const sid = nextSid(`sr02-${c.label}`)
      const artifactList = Array.from({ length: c.artifacts }, (_, i) =>
        makeArtifact(sid, `a-${i}.svg`)
      )
      artifactResponses.set(sid, () => Promise.resolve(artifactList))
      const taskList = Array.from({ length: c.tasks }, (_, i) =>
        makeTask(sid, `${sid}-t-${i}`, i < c.running)
      )
      act(() => {
        useBgTaskStore.getState().replaceSession(sid, taskList)
      })

      render(createElement(Probe, { sessionId: sid, enabled: true, includeTools: true }))
      await flush()

      expect(
        capture.current.map((item) => item.kind),
        c.label
      ).toEqual(c.expectedKinds)

      const byKind = Object.fromEntries(
        capture.current.map((item) => [item.kind, item])
      ) as Partial<Record<SessionRailActionKind, SessionRailItem>>

      expect(byKind.files).toMatchObject({
        id: 'session-files',
        kind: 'files',
        symbol: 'folder',
        label: en.panel.files,
        active: false
      })
      expect(byKind.files?.badge).toBeUndefined()

      if (c.artifacts > 0) {
        expect(byKind.artifacts).toMatchObject({
          id: 'session-artifacts',
          kind: 'artifacts',
          symbol: 'square.on.circle',
          label: en.panel.artifacts,
          active: false
        })
        expect(byKind.artifacts?.badge).toBeUndefined()
      }

      if (c.tasks > 0) {
        expect(byKind.tasks).toMatchObject({
          id: 'session-tasks',
          kind: 'tasks',
          symbol: 'square.stack.3d.up',
          label: en.panel.tasks,
          active: false
        })
        expect(byKind.tasks?.badge).toBe(c.expectedTaskBadge)
      }

      expect(byKind.config).toMatchObject({
        id: 'session-config',
        kind: 'config',
        symbol: 'slider.horizontal.3',
        label: en.sessionConfig.title
      })
      expect(byKind.config?.active).toBeUndefined()
      expect(byKind.config?.badge).toBeUndefined()
    }
  })

  it('SR-03 gates items and skips artifact.list when enabled=false, sessionId=null, or includeTools=false', async () => {
    const capture: { current: SessionRailItem[] } = { current: [] }
    function Probe(props: UseSessionRailItemsOptions): null {
      const items = useSessionRailItems(props)
      useEffect(() => {
        capture.current = items
      })
      return null
    }

    const sid = nextSid('sr03')
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'chart.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })

    // 1. enabled=false -> [] and no artifact.list call
    render(createElement(Probe, { sessionId: sid, enabled: false, includeTools: true }))
    await flush()
    expect(capture.current).toEqual([])
    expect(artifactListMock).not.toHaveBeenCalled()

    // 2. sessionId=null -> [] and no artifact.list call
    render(createElement(Probe, { sessionId: null, enabled: true, includeTools: true }))
    await flush()
    expect(capture.current).toEqual([])
    expect(artifactListMock).not.toHaveBeenCalled()

    // 3. includeTools=false (placeholder mode) -> only [config] and no artifact.list call
    render(createElement(Probe, { sessionId: sid, enabled: true, includeTools: false }))
    await flush()
    expect(capture.current).toEqual([
      {
        id: 'session-config',
        kind: 'config',
        symbol: 'slider.horizontal.3',
        label: en.sessionConfig.title
      }
    ])
    expect(artifactListMock).not.toHaveBeenCalled()
  })

  it('SR-04 maps activeTool exclusively to the matching tool item and never sets active on config', async () => {
    const capture: { current: SessionRailItem[] } = { current: [] }
    function Probe(props: UseSessionRailItemsOptions): null {
      const items = useSessionRailItems(props)
      useEffect(() => {
        capture.current = items
      })
      return null
    }

    const sid = nextSid('sr04')
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'a.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })

    const states: Array<SessionPanelTool | null> = [null, 'files', 'artifacts', 'tasks']
    for (const activeTool of states) {
      render(
        createElement(Probe, {
          sessionId: sid,
          enabled: true,
          includeTools: true,
          activeTool
        })
      )
      await flush()

      expect(capture.current.map((i) => i.kind)).toEqual(['files', 'artifacts', 'tasks', 'config'])
      for (const item of capture.current) {
        if (item.kind === 'config') {
          expect(item.active).toBeUndefined()
        } else {
          expect(item.active).toBe(item.kind === activeTool)
        }
      }
    }
  })

  it('SR-05 converts SessionRailItem[] to NativeRailGroup losslessly and returns null for empty list', () => {
    expect(toNativeSessionRailGroup([], 'chat-actions')).toBeNull()

    const items: SessionRailItem[] = [
      { id: 'session-files', kind: 'files', symbol: 'folder', label: 'Files', active: true },
      {
        id: 'session-artifacts',
        kind: 'artifacts',
        symbol: 'square.on.circle',
        label: 'Artifacts',
        active: false
      },
      {
        id: 'session-tasks',
        kind: 'tasks',
        symbol: 'square.stack.3d.up',
        label: 'Tasks',
        active: false,
        badge: 4
      },
      {
        id: 'session-config',
        kind: 'config',
        symbol: 'slider.horizontal.3',
        label: 'Session Config'
      }
    ]

    expect(toNativeSessionRailGroup(items, 'desktop-session')).toEqual({
      id: 'desktop-session',
      zone: 'bottom',
      items: [
        {
          id: 'session-files',
          symbol: 'folder',
          active: true,
          badge: undefined,
          accessibilityLabel: 'Files'
        },
        {
          id: 'session-artifacts',
          symbol: 'square.on.circle',
          active: false,
          badge: undefined,
          accessibilityLabel: 'Artifacts'
        },
        {
          id: 'session-tasks',
          symbol: 'square.stack.3d.up',
          active: false,
          badge: 4,
          accessibilityLabel: 'Tasks'
        },
        {
          id: 'session-config',
          symbol: 'slider.horizontal.3',
          active: undefined,
          badge: undefined,
          accessibilityLabel: 'Session Config'
        }
      ]
    })
  })

  it('SR-06 renders SessionRailCapsule buttons in order, handles badges (>0 / 99+ / 0 / undefined), and fires onAction', () => {
    const onAction = vi.fn()

    // Empty -> null
    render(createElement(SessionRailCapsule, { items: [], onAction }))
    expect(container.innerHTML).toBe('')

    // Non-empty with various badges
    const items: SessionRailItem[] = [
      {
        id: 'session-files',
        kind: 'files',
        symbol: 'folder',
        label: 'Files',
        active: true,
        badge: 0
      },
      {
        id: 'session-artifacts',
        kind: 'artifacts',
        symbol: 'square.on.circle',
        label: 'Artifacts',
        active: false
      },
      {
        id: 'session-tasks',
        kind: 'tasks',
        symbol: 'square.stack.3d.up',
        label: 'Tasks',
        active: false,
        badge: 120
      },
      {
        id: 'session-config',
        kind: 'config',
        symbol: 'slider.horizontal.3',
        label: 'Session Config',
        badge: 5
      }
    ]

    render(createElement(SessionRailCapsule, { items, onAction }))

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-session-rail-action]')
    )
    expect(buttons.map((b) => b.dataset.sessionRailAction)).toEqual([
      'files',
      'artifacts',
      'tasks',
      'config'
    ])
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Files',
      'Artifacts',
      'Tasks',
      'Session Config'
    ])
    expect(buttons.map((b) => b.getAttribute('title'))).toEqual([
      'Files',
      'Artifacts',
      'Tasks',
      'Session Config'
    ])

    // Badge assertions: 0 -> none, undefined -> none, 120 -> 99+, 5 -> 5
    expect(buttons[0].querySelector('[data-rail-badge]')).toBeNull()
    expect(buttons[1].querySelector('[data-rail-badge]')).toBeNull()
    expect(buttons[2].querySelector('[data-rail-badge]')?.textContent).toBe('99+')
    expect(buttons[3].querySelector('[data-rail-badge]')?.textContent).toBe('5')

    for (const button of buttons) {
      act(() => {
        button.click()
      })
    }
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(['files', 'artifacts', 'tasks', 'config'])
  })

  it('SR-07 handles sub-session artifact refresh, task completion/clear transitions, and artifact API errors/absence', async () => {
    const capture: { current: SessionRailItem[] } = { current: [] }
    function Probe(props: UseSessionRailItemsOptions): null {
      const items = useSessionRailItems(props)
      useEffect(() => {
        capture.current = items
      })
      return null
    }

    // ① Direct sub-session has artifact -> artifacts visible; after artifacts.changed + empty refetch -> disappears
    const parentId = nextSid('sr07-parent')
    const childId = nextSid('sr07-child')
    act(() => {
      useChatStore.setState({
        sessions: [
          { id: parentId, title: 'Parent', settings: {} } as never,
          { id: childId, parentId, title: 'Child', settings: {} } as never
        ]
      })
    })
    let subRows: SessionArtifact[] = [makeArtifact(childId, 'diagram.svg')]
    artifactResponses.set(parentId, () => Promise.resolve(subRows))

    render(createElement(Probe, { sessionId: parentId, enabled: true }))
    await flush()
    expect(capture.current.map((i) => i.kind)).toEqual(['files', 'artifacts', 'config'])

    subRows = []
    await emitAppEvent({ type: 'artifacts.changed', sessionIds: [childId] })
    expect(capture.current.map((i) => i.kind)).toEqual(['files', 'config'])

    // ② Running tasks finish -> tasks stays without badge; cleared -> tasks disappears
    act(() => {
      useBgTaskStore
        .getState()
        .replaceSession(parentId, [
          makeTask(parentId, `${parentId}-t1`, true),
          makeTask(parentId, `${parentId}-t2`, true)
        ])
    })
    expect(capture.current.find((i) => i.kind === 'tasks')?.badge).toBe(2)

    act(() => {
      useBgTaskStore
        .getState()
        .replaceSession(parentId, [
          makeTask(parentId, `${parentId}-t1`, false),
          makeTask(parentId, `${parentId}-t2`, false)
        ])
    })
    expect(capture.current.map((i) => i.kind)).toEqual(['files', 'tasks', 'config'])
    expect(capture.current.find((i) => i.kind === 'tasks')?.badge).toBeUndefined()

    act(() => {
      useBgTaskStore.getState().removeFinished(parentId)
    })
    expect(capture.current.map((i) => i.kind)).toEqual(['files', 'config'])

    // ③ artifact.list rejects -> no throw, remaining items render normally
    const errSid = nextSid('sr07-reject')
    artifactResponses.set(errSid, () => Promise.reject(new Error('network down')))
    act(() => {
      useBgTaskStore.getState().replaceSession(errSid, [makeTask(errSid, `${errSid}-t1`, true)])
    })
    expect(() => {
      render(createElement(Probe, { sessionId: errSid, enabled: true }))
    }).not.toThrow()
    await flush()
    expect(capture.current.map((i) => i.kind)).toEqual(['files', 'tasks', 'config'])
    expect(capture.current.find((i) => i.kind === 'tasks')?.badge).toBe(1)

    // ③b getHostApi().artifact missing -> no throw, remaining items render normally
    installHostApi({ withArtifact: false })
    const noApiSid = nextSid('sr07-no-api')
    act(() => {
      useBgTaskStore
        .getState()
        .replaceSession(noApiSid, [makeTask(noApiSid, `${noApiSid}-t1`, true)])
    })
    expect(() => {
      render(createElement(Probe, { sessionId: noApiSid, enabled: true }))
    }).not.toThrow()
    await flush()
    expect(capture.current.map((i) => i.kind)).toEqual(['files', 'tasks', 'config'])
  })

  it('SR-08 keeps labels, HTML aria-label/title, and native accessibilityLabel consistent across en / zh / ja', async () => {
    const sid = nextSid('sr08')
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'spec.md')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })

    const capture: { current: SessionRailItem[] } = { current: [] }
    function Harness(): ReactNode {
      const items = useSessionRailItems({ sessionId: sid, enabled: true })
      useEffect(() => {
        capture.current = items
      })
      return createElement(SessionRailCapsule, { items, onAction: () => undefined })
    }

    render(createElement(Harness))
    await flush()

    for (const lang of ['en', 'zh', 'ja'] as Lang[]) {
      await act(async () => {
        await i18n.changeLanguage(lang)
      })
      const bundle = LOCALES[lang]
      const expectedLabels = [
        bundle.panel.files,
        bundle.panel.artifacts,
        bundle.panel.tasks,
        bundle.sessionConfig.title
      ]

      expect(
        capture.current.map((i) => i.label),
        lang
      ).toEqual(expectedLabels)

      const buttons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-session-rail-action]')
      )
      expect(
        buttons.map((b) => b.getAttribute('aria-label')),
        lang
      ).toEqual(expectedLabels)
      expect(
        buttons.map((b) => b.getAttribute('title')),
        lang
      ).toEqual(expectedLabels)

      const nativeGroup = toNativeSessionRailGroup(capture.current, 'chat-actions')
      expect(
        nativeGroup?.items.map((i) => i.accessibilityLabel),
        lang
      ).toEqual(expectedLabels)
    }
  })
})

// ── B. 竖向控制轨方向、容器与原生桥接契约 ────────────────────────────────────

describe('useVerticalBarEdge / nativeRailBridge / VerticalRail', () => {
  it('NR-01 reads dataset.verticalBarEdge with fallback to none and updates on shuvix-layout-metrics', () => {
    const capture: { current: VerticalBarEdge } = { current: 'none' }
    function Probe(): null {
      const edge = useVerticalBarEdge()
      useEffect(() => {
        capture.current = edge
      })
      return null
    }

    render(createElement(Probe))
    expect(capture.current).toBe('none')

    setLayoutDataset({ verticalBarEdge: 'leading' })
    expect(capture.current).toBe('leading')

    setLayoutDataset({ verticalBarEdge: 'trailing' })
    expect(capture.current).toBe('trailing')

    setLayoutDataset({ verticalBarEdge: 'none' })
    expect(capture.current).toBe('none')

    setLayoutDataset({ verticalBarEdge: 'top' })
    expect(capture.current).toBe('none')

    setLayoutDataset({ verticalBarEdge: '' })
    expect(capture.current).toBe('none')

    setLayoutDataset({ verticalBarEdge: 'leading' })
    expect(capture.current).toBe('leading')
  })

  it('NR-02 enforces priority ownership stack and temporary suppression via useSuppressNativeVerticalRail', () => {
    const sent: NativeRailSpec[] = []
    nativeWindow.__shuvixSetNativeVerticalRail = vi.fn((spec: NativeRailSpec) => {
      sent.push(spec)
    })
    setLayoutDataset({ nativeVerticalRail: 'true' })

    const p10Action = vi.fn()
    const p20Action = vi.fn()

    const spec10: NativeRailSpec = {
      visible: true,
      groups: [{ id: 'g10', zone: 'bottom', items: [{ id: 'a10', symbol: 'folder' }] }]
    }
    const spec20: NativeRailSpec = {
      visible: true,
      groups: [{ id: 'g20', zone: 'bottom', items: [{ id: 'a20', symbol: 'chevron.left' }] }]
    }

    function Owner({
      priority,
      spec,
      onAction
    }: {
      priority: number
      spec: NativeRailSpec | null
      onAction?: (d: NativeRailActionDetail) => void
    }): null {
      useNativeVerticalRail(priority, spec, onAction)
      return null
    }

    function Suppressor({ active }: { active: boolean }): null {
      useSuppressNativeVerticalRail(active)
      return null
    }

    // Mount priority 10
    render(createElement(Owner, { priority: 10, spec: spec10, onAction: p10Action }))
    expect(sent.at(-1)).toEqual(spec10)

    // Mount priority 20 alongside priority 10 -> priority 20 wins
    render(
      createElement(
        'div',
        null,
        createElement(Owner, { key: 'p10', priority: 10, spec: spec10, onAction: p10Action }),
        createElement(Owner, { key: 'p20', priority: 20, spec: spec20, onAction: p20Action })
      )
    )
    expect(sent.at(-1)).toEqual(spec20)

    // Unmount priority 20 -> priority 10 regains ownership
    render(
      createElement(
        'div',
        null,
        createElement(Owner, { key: 'p10', priority: 10, spec: spec10, onAction: p10Action })
      )
    )
    expect(sent.at(-1)).toEqual(spec10)

    // Activate suppression (priority 30) -> { visible: false, groups: [] } and actions do not reach p10
    render(
      createElement(
        'div',
        null,
        createElement(Owner, { key: 'p10', priority: 10, spec: spec10, onAction: p10Action }),
        createElement(Suppressor, { key: 'sup', active: true })
      )
    )
    expect(sent.at(-1)).toEqual({ visible: false, groups: [] })

    act(() => {
      window.dispatchEvent(
        new CustomEvent('shuvixNativeRailAction', {
          detail: { id: 'a10', rect: { left: 0, top: 0, right: 40, bottom: 40 } }
        })
      )
    })
    expect(p10Action).not.toHaveBeenCalled()

    // Deactivate suppression -> priority 10 spec restored and actions resume
    render(
      createElement(
        'div',
        null,
        createElement(Owner, { key: 'p10', priority: 10, spec: spec10, onAction: p10Action }),
        createElement(Suppressor, { key: 'sup', active: false })
      )
    )
    expect(sent.at(-1)).toEqual(spec10)

    act(() => {
      window.dispatchEvent(
        new CustomEvent('shuvixNativeRailAction', {
          detail: { id: 'a10', rect: { left: 0, top: 0, right: 40, bottom: 40 } }
        })
      )
    })
    expect(p10Action).toHaveBeenCalledTimes(1)
    expect(p10Action).toHaveBeenCalledWith({
      id: 'a10',
      rect: { left: 0, top: 0, right: 40, bottom: 40 }
    })
  })

  it('NR-03 handles object/JSON details, ignores malformed/empty/unregistered actions, and tolerates missing native setter', () => {
    setLayoutDataset({ nativeVerticalRail: 'true' })
    const received: NativeRailActionDetail[] = []

    const spec: NativeRailSpec = {
      visible: true,
      groups: [{ id: 'g', zone: 'bottom', items: [{ id: 'session-files', symbol: 'folder' }] }]
    }

    function Owner({ activeSpec }: { activeSpec: NativeRailSpec | null }): null {
      useNativeVerticalRail(10, activeSpec, (detail) => {
        if (sessionRailActionKindOfId(detail.id)) received.push(detail)
      })
      return null
    }

    // Without window.__shuvixSetNativeVerticalRail: mount and update do not throw
    expect(() => {
      render(createElement(Owner, { activeSpec: spec }))
      render(
        createElement(Owner, {
          activeSpec: {
            visible: true,
            groups: [
              {
                id: 'g',
                zone: 'bottom',
                items: [{ id: 'session-config', symbol: 'slider.horizontal.3' }]
              }
            ]
          }
        })
      )
    }).not.toThrow()

    // Object detail
    const rect1 = { left: 10, top: 20, right: 50, bottom: 60 }
    act(() => {
      window.dispatchEvent(
        new CustomEvent('shuvixNativeRailAction', {
          detail: { id: 'session-files', rect: rect1 }
        })
      )
    })

    // JSON string detail
    const rect2 = { left: 1, top: 2, right: 3, bottom: 4 }
    act(() => {
      window.dispatchEvent(
        new CustomEvent('shuvixNativeRailAction', {
          detail: JSON.stringify({ id: 'session-config', rect: rect2 })
        })
      )
    })

    // Malformed JSON, missing id, null detail, unregistered id -> silently ignored, no throw
    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent('shuvixNativeRailAction', { detail: '{not-valid-json' })
        )
        window.dispatchEvent(
          new CustomEvent('shuvixNativeRailAction', {
            detail: { rect: rect1 }
          })
        )
        window.dispatchEvent(new CustomEvent('shuvixNativeRailAction', { detail: null }))
        window.dispatchEvent(
          new CustomEvent('shuvixNativeRailAction', {
            detail: { id: 'unregistered-action-id', rect: rect1 }
          })
        )
      })
    }).not.toThrow()

    expect(received).toEqual([
      { id: 'session-files', rect: rect1 },
      { id: 'session-config', rect: rect2 }
    ])

    // Unmounted (no active owner) -> dispatching action does not throw
    unmount()
    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent('shuvixNativeRailAction', {
            detail: { id: 'session-files', rect: rect1 }
          })
        )
      })
    }).not.toThrow()
  })

  it('NR-04 toggles VerticalRail between interactive HTML fallback and hidden native placeholder wrapper', () => {
    const onClick = vi.fn()
    function Sample({ edge }: { edge: ActiveVerticalBarEdge }): ReactNode {
      return createElement(
        VerticalRailEl,
        { edge, roleName: 'chat' },
        createElement('button', { type: 'button', 'data-test-btn': '', onClick }, 'Tap')
      )
    }

    // HTML fallback mode (nativeVerticalRail not enabled)
    render(createElement(Sample, { edge: 'trailing' }))
    const aside = container.querySelector<HTMLElement>('aside[data-mobile-rail="trailing"]')
    expect(aside).not.toBeNull()
    expect(aside?.dataset.nativeRail).toBeUndefined()
    expect(aside?.querySelector('[aria-hidden="true"]')).toBeNull()

    const btn = aside!.querySelector<HTMLButtonElement>('[data-test-btn]')!
    act(() => {
      btn.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)

    // Switch to native mode
    setLayoutDataset({ nativeVerticalRail: 'true' })
    expect(aside?.dataset.nativeRail).toBe('true')
    const wrapper = aside?.firstElementChild as HTMLElement | null
    expect(wrapper?.getAttribute('aria-hidden')).toBe('true')
    expect(wrapper?.style.visibility).toBe('hidden')
    expect(wrapper?.style.pointerEvents).toBe('none')

    // Switch back to HTML fallback mode
    setLayoutDataset({ nativeVerticalRail: null })
    expect(aside?.dataset.nativeRail).toBeUndefined()
    expect(aside?.querySelector('[aria-hidden="true"]')).toBeNull()
  })
})
