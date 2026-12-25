// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'

type MenuAction = (action: string) => void

const mocks = vi.hoisted(() => {
  const state = {
    lastMenu: null as null | { items: ContextMenuItem[]; onAction: MenuAction }
  }
  return {
    state,
    showContextMenu: vi.fn((_e: unknown, items: ContextMenuItem[], onAction: MenuAction): void => {
      state.lastMenu = { items, onAction }
    })
  }
})

vi.mock('../contextmenu/ContextMenuProvider', () => ({
  useContextMenu: () => mocks.showContextMenu
}))

vi.mock('@shuvix/chat-ui', () => ({
  useAppEvent: () => {},
  useChatStore: (selector: (s: { sessions: never[]; activeSessionId: null }) => unknown): unknown =>
    selector({ sessions: [], activeSessionId: null }),
  useChatHost: () => ({ appearance: { focusMode: false } }),
  copyToClipboard: vi.fn()
}))

import { BotKnowledgeFolder, ProjectKnowledgeFolder } from './ProjectKnowledgeFolder'
import { KnowledgeGroup } from './KnowledgeGroup'
import {
  KnowledgeTreeView,
  type KnowledgeGroupAdapter,
  type KnowledgeListing,
  type KnowledgeTreeViewProps
} from './KnowledgeTreeView'
import type { KnowledgeTreeDir } from './knowledgeTree'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const EMPTY_LISTING: KnowledgeListing = {
  entries: [],
  root: '/r',
  userRoot: '/u',
  dirs: [],
  bundleNames: {},
  bundleDirs: {}
}

let container: HTMLDivElement
let root: Root
let slots: HTMLElement[] = []

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { translation: en }, zh: { translation: zh } },
    interpolation: { escapeValue: false }
  })
})

beforeEach(() => {
  mocks.showContextMenu.mockClear()
  mocks.state.lastMenu = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  act(() => root.unmount())
  container.remove()
  for (const slot of slots) slot.remove()
  slots = []
  mocks.showContextMenu.mockClear()
  mocks.state.lastMenu = null
  await i18n.changeLanguage('en')
})

async function mountNode(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(node)
    for (let i = 0; i < 4; i++) await Promise.resolve()
  })
}

function shape(items: ContextMenuItem[]): string[] {
  return items.map((item) => (item.type === 'separator' ? 'sep' : (item.id ?? '')))
}

function lastItems(): ContextMenuItem[] {
  expect(mocks.state.lastMenu).not.toBeNull()
  return mocks.state.lastMenu!.items
}

async function runAction(action: string): Promise<void> {
  await act(async () => {
    mocks.state.lastMenu!.onAction(action)
    await Promise.resolve()
  })
}

function rightClick(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
}

function makeAdapter(overrides: Partial<KnowledgeGroupAdapter> = {}): KnowledgeGroupAdapter {
  return {
    list: vi.fn(async () => EMPTY_LISTING),
    open: vi.fn(),
    openFolder: vi.fn(),
    ...overrides
  }
}

function treeProps(
  adapter: KnowledgeGroupAdapter,
  node: KnowledgeTreeDir,
  draftsStart = vi.fn()
): KnowledgeTreeViewProps {
  return {
    adapter,
    listing: EMPTY_LISTING,
    files: [],
    dirs: [node],
    depth: 0,
    drafts: {
      draft: null,
      error: null,
      creating: false,
      start: draftsStart,
      close: vi.fn(),
      commit: vi.fn(async () => {})
    },
    isDirOpen: () => false,
    toggleDir: vi.fn(),
    activeNotePath: null,
    dimInactive: false
  }
}

describe('侧栏知识库右键菜单手动新建/打开管理员会话', () => {
  it('U01 项目库与 Bot 库根右键含管理员项且只按各自 bundle 打开', async () => {
    for (const kind of ['project', 'bot'] as const) {
      const bundle = kind === 'project' ? 'projects/p1' : 'bots/bkey'
      const openOrCreateLibrarian = vi.fn(async () => {})
      const createEntry = vi.fn(async () => ({ success: true }))
      const createFolder = vi.fn(async () => ({ success: true }))
      const adapter = makeAdapter({
        openOrCreateLibrarian,
        createEntry,
        createFolder
      })
      await mountNode(
        kind === 'project'
          ? createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter, enabled: true })
          : createElement(BotKnowledgeFolder, {
              botName: 'B',
              bundle,
              adapter,
              enabled: true
            })
      )
      const row = container.querySelector(
        kind === 'project' ? '[data-project-knowledge]' : '[data-bot-knowledge]'
      )!
      expect(row).not.toBeNull()
      rightClick(row)
      expect(shape(lastItems())).toEqual(['open-librarian', 'sep', 'new-entry', 'new-folder'])
      expect(lastItems()[0].label).toBe('Knowledge Librarian')
      await runAction('open-librarian')
      expect(openOrCreateLibrarian).toHaveBeenCalledTimes(1)
      expect(openOrCreateLibrarian).toHaveBeenCalledWith(bundle)
      expect(createEntry).not.toHaveBeenCalled()
      expect(createFolder).not.toHaveBeenCalled()
      expect(container.querySelector('input')).toBeNull()
      act(() => root.unmount())
      root = createRoot(container)
    }
  })

  it('U02 三档 adapter 注入矩阵决定菜单项、separator 与语言文案', async () => {
    const createEntry = vi.fn(async () => ({ success: true }))
    const createFolder = vi.fn(async () => ({ success: true }))
    await mountNode(
      createElement(ProjectKnowledgeFolder, {
        projectId: 'p1',
        adapter: makeAdapter({ createEntry, createFolder }),
        enabled: true
      })
    )
    rightClick(container.querySelector('[data-project-knowledge]')!)
    expect(shape(lastItems())).toEqual(['new-entry', 'new-folder'])

    mocks.showContextMenu.mockClear()
    mocks.state.lastMenu = null
    await act(async () => {
      await i18n.changeLanguage('zh')
    })
    const onlyLibrarian = vi.fn(async () => {})
    await mountNode(
      createElement(ProjectKnowledgeFolder, {
        projectId: 'p1',
        adapter: makeAdapter({ openOrCreateLibrarian: onlyLibrarian }),
        enabled: true
      })
    )
    rightClick(container.querySelector('[data-project-knowledge]')!)
    expect(shape(lastItems())).toEqual(['open-librarian'])
    expect(lastItems()[0].label).toBe('知识库管理员')

    mocks.showContextMenu.mockClear()
    mocks.state.lastMenu = null
    await mountNode(
      createElement(ProjectKnowledgeFolder, {
        projectId: 'p1',
        adapter: makeAdapter(),
        enabled: true
      })
    )
    const emptyRow = container.querySelector('[data-project-knowledge]')!
    expect(emptyRow.querySelector('button')).toBeNull()
    rightClick(emptyRow)
    expect(mocks.showContextMenu).not.toHaveBeenCalled()
  })

  it('U03 可写库根树节点右键含管理员项且打开不触发新建草稿', async () => {
    const openOrCreateLibrarian = vi.fn(async () => {})
    const adapter = makeAdapter({
      openOrCreateLibrarian,
      createEntry: vi.fn(async () => ({ success: true })),
      createFolder: vi.fn(async () => ({ success: true }))
    })
    const node: KnowledgeTreeDir = {
      path: 'knowledge/notes',
      name: 'notes',
      title: 'notes',
      scopeDir: null,
      readonly: false,
      files: [],
      dirs: []
    }
    const draftsStart = vi.fn()
    await mountNode(createElement(KnowledgeTreeView, treeProps(adapter, node, draftsStart)))
    rightClick(container.querySelector('[data-knowledge-dir="knowledge/notes"]')!)
    expect(shape(lastItems())).toEqual(['open-librarian', 'sep', 'new-entry', 'new-folder'])
    await runAction('open-librarian')
    expect(openOrCreateLibrarian).toHaveBeenCalledWith('knowledge/notes')
    expect(draftsStart).not.toHaveBeenCalled()
  })

  it('U04 内置只读库根、固定容器与普通子目录均不提供管理员菜单项', async () => {
    const adapter = makeAdapter({
      openOrCreateLibrarian: vi.fn(async () => {}),
      createEntry: vi.fn(async () => ({ success: true })),
      createFolder: vi.fn(async () => ({ success: true }))
    })
    const cases: Array<{ node: KnowledgeTreeDir; expected: string[] | null }> = [
      {
        node: {
          path: 'builtin/shuvix',
          name: 'shuvix',
          title: 'ShuviX',
          scopeDir: null,
          readonly: true,
          files: [],
          dirs: []
        },
        expected: null
      },
      {
        node: {
          path: 'projects',
          name: 'projects',
          title: null,
          scopeDir: 'projects',
          readonly: false,
          files: [],
          dirs: []
        },
        expected: null
      },
      {
        node: {
          path: 'knowledge/notes/sub',
          name: 'sub',
          title: null,
          scopeDir: null,
          readonly: false,
          files: [],
          dirs: []
        },
        expected: ['new-entry', 'new-folder']
      }
    ]
    for (const { node, expected } of cases) {
      mocks.showContextMenu.mockClear()
      mocks.state.lastMenu = null
      await mountNode(createElement(KnowledgeTreeView, treeProps(adapter, node)))
      rightClick(container.querySelector(`[data-knowledge-dir="${node.path}"]`)!)
      if (expected === null) {
        expect(mocks.showContextMenu).not.toHaveBeenCalled()
      } else {
        expect(shape(lastItems())).toEqual(expected)
        expect(lastItems().some((i) => i.id === 'open-librarian')).toBe(false)
      }
    }
    expect(adapter.openOrCreateLibrarian).not.toHaveBeenCalled()
  })

  it('U05 库根缺省无管理员项时保留原新建行为，仅有管理员能力时不出分隔线', async () => {
    const node: KnowledgeTreeDir = {
      path: 'knowledge/notes',
      name: 'notes',
      title: null,
      scopeDir: null,
      readonly: false,
      files: [],
      dirs: []
    }
    const createEntry = vi.fn(async () => ({ success: true }))
    const createFolder = vi.fn(async () => ({ success: true }))
    const draftsStart = vi.fn()
    await mountNode(
      createElement(
        KnowledgeTreeView,
        treeProps(makeAdapter({ createEntry, createFolder }), node, draftsStart)
      )
    )
    const selector = '[data-knowledge-dir="knowledge/notes"]'
    rightClick(container.querySelector(selector)!)
    expect(shape(lastItems())).toEqual(['new-entry', 'new-folder'])
    await runAction('new-entry')
    expect(draftsStart).toHaveBeenCalledWith('entry', 'knowledge/notes')

    await mountNode(
      createElement(
        KnowledgeTreeView,
        treeProps(makeAdapter({ openOrCreateLibrarian: vi.fn(async () => {}) }), node, draftsStart)
      )
    )
    rightClick(container.querySelector(selector)!)
    expect(shape(lastItems())).toEqual(['open-librarian'])
  })

  it('U06 drill 单库页 ⋮ 菜单含管理员项并按库 bundle 打开', async () => {
    const openOrCreateLibrarian = vi.fn(async () => {})
    const createEntry = vi.fn(async () => ({ success: true }))
    const createFolder = vi.fn(async () => ({ success: true }))
    const adapter = makeAdapter({
      list: vi.fn(async () => ({
        ...EMPTY_LISTING,
        dirs: ['knowledge/notes']
      })),
      openOrCreateLibrarian,
      createEntry,
      createFolder
    })
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    slots.push(slot)
    await mountNode(
      createElement(KnowledgeGroup, {
        adapter,
        drill: { scope: 'knowledge:knowledge/notes', onOpen: vi.fn(), menuSlot: slot }
      })
    )
    const menuButton = slot.querySelector('button[data-library-menu]')!
    expect(menuButton).not.toBeNull()
    act(() => {
      menuButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(shape(lastItems())).toEqual([
      'open-librarian',
      'sep',
      'new-entry',
      'new-folder',
      'sep',
      'refresh'
    ])
    await runAction('open-librarian')
    expect(openOrCreateLibrarian).toHaveBeenCalledWith('knowledge/notes')
    expect(createEntry).not.toHaveBeenCalled()
    expect(createFolder).not.toHaveBeenCalled()
  })

  it('U07 只读内置库 drill 页 ⋮ 菜单只有刷新且重扫不碰管理员', async () => {
    const openOrCreateLibrarian = vi.fn(async () => {})
    const list = vi.fn(
      async (): Promise<KnowledgeListing> => ({
        ...EMPTY_LISTING,
        dirs: ['builtin/shuvix']
      })
    )
    const adapter = makeAdapter({
      list,
      openOrCreateLibrarian,
      createEntry: vi.fn(async () => ({ success: true })),
      createFolder: vi.fn(async () => ({ success: true }))
    })
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    slots.push(slot)
    await mountNode(
      createElement(KnowledgeGroup, {
        adapter,
        drill: { scope: 'knowledge:builtin/shuvix', onOpen: vi.fn(), menuSlot: slot }
      })
    )
    const menuButton = slot.querySelector('button[data-library-menu]')!
    expect(menuButton).not.toBeNull()
    list.mockClear()
    act(() => {
      menuButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(shape(lastItems())).toEqual(['refresh'])
    expect(lastItems()).toHaveLength(1)
    await runAction('refresh')
    expect(list).toHaveBeenCalledTimes(1)
    expect(openOrCreateLibrarian).not.toHaveBeenCalled()
  })
})
