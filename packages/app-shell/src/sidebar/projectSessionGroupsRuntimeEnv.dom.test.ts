// @vitest-environment jsdom
/**
 * 侧栏分组头右键 / ⋮ 菜单「在运行环境中新建」子菜单（ProjectSessionGroups & Sidebar，jsdom）。
 *
 *   ENV-M01 项目分组头菜单注入 runtimeEnvironments：首项 new-chat → onNewChat(projectId)，紧随
 *           new-chat-in-env 子菜单，子项按序包含所有环境并对 isDefault: true 套用 defaultOptionLabel
 *   ENV-M02 项目分组点击子菜单项：分别回调 onNewChat(projectId, { runtimeEnvId: 'host' })
 *           与 onNewChat(projectId, { runtimeEnvId: '<custom-id>' })
 *   ENV-M03 聊天（临时）分组头菜单注入 runtimeEnvironments：保留 new-chat → onNewChat(null)，
 *           下方出现 new-chat-in-env 子菜单、无 edit-project，点击子项回调 onNewChat(null, { runtimeEnvId })
 *   ENV-M04 未注入（undefined）或空数组（[]）时，项目组与聊天组菜单均不出现 new-chat-in-env 子菜单
 *   ENV-M05 经 <Sidebar runtimeEnvironments={…}> 触发子菜单项（'host' 与自定义 ID）及原「新建会话」，
 *           验证 getChatApi().session.create 收到精确参数
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'

interface StoreSession {
  id: string
  title: string
  projectId: string | null
  parentId: string | null
  storageKind?: string
  settings: Record<string, unknown>
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

const mocks = vi.hoisted(() => {
  const sessionCreate = vi.fn(async (params: Record<string, unknown>) => ({
    id: `created-${Math.random().toString(36).slice(2, 8)}`,
    title: 'New Chat',
    projectId: (params.projectId as string | null) ?? null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: params.runtimeEnvId ? { runtimeEnvId: params.runtimeEnvId } : {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1
  }))
  const sessionList = vi.fn(async () => [] as StoreSession[])
  const setSessions = vi.fn((sessions: StoreSession[]) => {
    store.sessions = sessions
  })
  const setActiveSessionId = vi.fn((id: string | null) => {
    store.activeSessionId = id
  })
  const store = {
    sessions: [] as StoreSession[],
    activeSessionId: null as string | null,
    setSessions,
    setActiveSessionId,
    streaming: {} as Record<string, boolean>,
    interrupted: {} as Record<string, boolean>
  }
  return { sessionCreate, sessionList, setSessions, setActiveSessionId, store }
})

vi.mock('@shuvix/chat-ui', async () => {
  const { createElement: h } = await import('react')
  return {
    RedactedText: ({ text }: { text: string }) => text,
    RedactionSessionProvider: ({ children }: { children: unknown }) => children,
    BotAvatar: ({ name }: { name: string }) => h('span', { 'data-avatar': name }),
    useChatStore: Object.assign(
      (selector: (s: typeof mocks.store) => unknown) => selector(mocks.store),
      {
        getState: () => mocks.store
      }
    ),
    selectStreamingSessions: (s: typeof mocks.store) => s.streaming,
    useBgTaskStore: () => ({}),
    useUnreadStore: (selector: (s: { unread: Record<string, unknown> }) => unknown) =>
      selector({ unread: {} }),
    selectBgRunKinds: () => ({}),
    selectInterruptedSessions: (s: typeof mocks.store) => s.interrupted,
    selectAllPendingCounts: () => ({}),
    useChatHost: () => ({ appearance: { focusMode: false } }),
    useAppEvent: () => {},
    getChatApi: () => ({
      message: { list: async () => [] },
      session: {
        create: mocks.sessionCreate,
        list: mocks.sessionList
      },
      app: {
        platform: 'darwin',
        onNewChat: () => () => {},
        onNewProject: () => () => {}
      }
    })
  }
})

import {
  ProjectSessionGroups,
  type ProjectSessionGroupsProps,
  type SidebarRuntimeEnvOption
} from './ProjectSessionGroups'
import { Sidebar } from './Sidebar'
import { ContextMenuProvider } from '../contextmenu/ContextMenuProvider'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = { id: 'p1', name: 'Proj' }
const S = en.sidebar
const R = en.runtimeEnv

const ENVS: SidebarRuntimeEnvOption[] = [
  { id: 'host', name: 'Local Host' },
  { id: 'env-alpine', name: 'Alpine Dev', isDefault: true },
  { id: 'env-rust', name: 'Rust Sandbox' }
]

let container: HTMLDivElement
let root: Root
let menus: ContextMenuItem[][]
let picks: Array<string | null>
let onNewChat: Mock<(projectId: string | null, options?: { runtimeEnvId?: string }) => void>

function findItem(items: ContextMenuItem[], id: string): ContextMenuItem | undefined {
  for (const item of items) {
    if (item.id === id) return item
    const inSub = item.submenu ? findItem(item.submenu, id) : undefined
    if (inSub) return inSub
  }
  return undefined
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function makeMenuProvider(): Omit<ComponentProps<typeof ContextMenuProvider>, 'children'> {
  return {
    render: async (items: ContextMenuItem[]) => {
      menus.push(items)
      const id = picks.length > 0 ? picks.shift()! : null
      if (id === null) return null
      const hit = findItem(items, id)
      return hit && hit.enabled !== false ? id : null
    }
  }
}

async function mountGroups(props: Partial<ProjectSessionGroupsProps> = {}): Promise<void> {
  type ProviderProps = ComponentProps<typeof ContextMenuProvider>
  act(() =>
    root.render(
      createElement(
        ContextMenuProvider,
        makeMenuProvider() as ProviderProps,
        createElement(ProjectSessionGroups, {
          projects: [PROJECT],
          collapsed: new Set<string>(),
          onToggleGroup: () => {},
          onNewChat,
          onDelete: () => {},
          onEditProject: () => {},
          ...props
        })
      )
    )
  )
  await flush()
}

async function mountSidebar(runtimeEnvironments?: SidebarRuntimeEnvOption[]): Promise<void> {
  type ProviderProps = ComponentProps<typeof ContextMenuProvider>
  act(() =>
    root.render(
      createElement(
        ContextMenuProvider,
        makeMenuProvider() as ProviderProps,
        createElement(Sidebar, {
          projects: [PROJECT],
          onOpenFolder: () => {},
          onOpenSettings: () => {},
          onEditProject: () => {},
          runtimeEnvironments
        })
      )
    )
  )
  await flush()
}

const projectHeader = (): HTMLElement => {
  const el = container.querySelector<HTMLElement>('[data-group="project"]')
  if (!el) throw new Error('project header not rendered')
  return el
}

const chatsHeader = (): HTMLElement => {
  const el = container.querySelector<HTMLElement>('[data-group="temp"]')
  if (!el) throw new Error('chats header not rendered')
  return el
}

const moreButton = (header: HTMLElement): HTMLElement => {
  const btn = [...header.querySelectorAll<HTMLElement>('button')].find(
    (b) => b.getAttribute('aria-label') === S.moreActions
  )
  if (!btn) throw new Error('more button not found')
  return btn
}

async function rightClick(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
  await flush()
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await flush()
}

const ids = (items: ContextMenuItem[]): string[] => items.map((item) => item.id ?? item.type ?? '?')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  menus = []
  picks = []
  onNewChat = vi.fn()
  mocks.sessionCreate.mockClear()
  mocks.sessionList.mockClear()
  mocks.setSessions.mockClear()
  mocks.setActiveSessionId.mockClear()
  mocks.store.sessions = []
  mocks.store.activeSessionId = null
  mocks.store.streaming = {}
  mocks.store.interrupted = {}
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('ProjectSessionGroups 运行环境子菜单', () => {
  it('ENV-M01 项目分组头右键与 ⋮ 菜单：首项 new-chat，紧随 new-chat-in-env 子菜单且默认项套用 defaultOptionLabel', async () => {
    await mountGroups({ runtimeEnvironments: ENVS })

    picks = ['new-chat']
    await rightClick(projectHeader())
    expect(menus).toHaveLength(1)
    expect(ids(menus[0])).toEqual(['new-chat', 'new-chat-in-env', 'edit-project'])
    expect(menus[0][0].label).toBe(S.newChat)
    expect(onNewChat.mock.calls).toEqual([['p1']])

    const sub = menus[0][1]
    expect(sub.label).toBe(R.newChatInEnv)
    expect(sub.submenu).toEqual([
      { id: 'new-chat-env:host', label: 'Local Host' },
      { id: 'new-chat-env:env-alpine', label: 'Alpine Dev (Default)' },
      { id: 'new-chat-env:env-rust', label: 'Rust Sandbox' }
    ])

    // ⋮ 按钮打开同一份菜单
    await click(moreButton(projectHeader()))
    expect(menus).toHaveLength(2)
    expect(menus[1]).toEqual(menus[0])
    expect(onNewChat).toHaveBeenCalledTimes(1)
  })

  it('ENV-M02 项目分组点击子菜单项分别回调 onNewChat(projectId, { runtimeEnvId })', async () => {
    await mountGroups({ runtimeEnvironments: ENVS })

    picks = ['new-chat-env:host', 'new-chat-env:env-alpine']
    await rightClick(projectHeader())
    await rightClick(projectHeader())

    expect(onNewChat.mock.calls).toEqual([
      ['p1', { runtimeEnvId: 'host' }],
      ['p1', { runtimeEnvId: 'env-alpine' }]
    ])
  })

  it('ENV-M03 聊天（临时）分组头菜单：保留 new-chat、下方出现 new-chat-in-env、无 edit-project，点击子项回调 onNewChat(null, { runtimeEnvId })', async () => {
    await mountGroups({ runtimeEnvironments: ENVS })

    picks = ['new-chat', 'new-chat-env:host', 'new-chat-env:env-rust']
    await rightClick(chatsHeader())
    expect(menus).toHaveLength(1)
    expect(ids(menus[0])).toEqual(['new-chat', 'new-chat-in-env'])
    expect(menus[0][1].submenu).toEqual([
      { id: 'new-chat-env:host', label: 'Local Host' },
      { id: 'new-chat-env:env-alpine', label: 'Alpine Dev (Default)' },
      { id: 'new-chat-env:env-rust', label: 'Rust Sandbox' }
    ])

    await rightClick(chatsHeader())
    await click(moreButton(chatsHeader()))

    expect(onNewChat.mock.calls).toEqual([
      [null],
      [null, { runtimeEnvId: 'host' }],
      [null, { runtimeEnvId: 'env-rust' }]
    ])
  })

  it.each<[string, SidebarRuntimeEnvOption[] | undefined]>([
    ['未注入（undefined）', undefined],
    ['空数组（[]）', []]
  ])('ENV-M04 %s 时，项目组与聊天组菜单均不出现 new-chat-in-env', async (_label, envs) => {
    await mountGroups({ runtimeEnvironments: envs })

    await rightClick(projectHeader())
    await rightClick(chatsHeader())

    expect(menus).toHaveLength(2)
    expect(ids(menus[0])).toEqual(['new-chat', 'edit-project'])
    expect(ids(menus[1])).toEqual(['new-chat'])
  })
})

describe('Sidebar 透传 runtimeEnvId 至 session.create', () => {
  it('ENV-M05 经 <Sidebar> 触发子菜单项（host / 自定义 ID）与原「新建会话」分别传递精确参数', async () => {
    await mountSidebar(ENVS)

    // 项目分组：host / 自定义 ID / 默认新建会话
    picks = ['new-chat-env:host', 'new-chat-env:env-alpine', 'new-chat']
    await rightClick(projectHeader())
    await rightClick(projectHeader())
    await rightClick(projectHeader())

    // 临时聊天分组：自定义 ID / 默认新建会话
    picks = ['new-chat-env:env-rust', 'new-chat']
    await rightClick(chatsHeader())
    await rightClick(chatsHeader())

    expect(mocks.sessionCreate.mock.calls).toEqual([
      [{ projectId: 'p1', runtimeEnvId: 'host' }],
      [{ projectId: 'p1', runtimeEnvId: 'env-alpine' }],
      [{ projectId: 'p1' }],
      [{ projectId: null, runtimeEnvId: 'env-rust' }],
      [{ projectId: null }]
    ])
    // 原「新建会话」参数对象不包含 runtimeEnvId 键
    expect('runtimeEnvId' in mocks.sessionCreate.mock.calls[2][0]).toBe(false)
    expect('runtimeEnvId' in mocks.sessionCreate.mock.calls[4][0]).toBe(false)
  })
})
