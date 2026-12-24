// @vitest-environment jsdom
/**
 * 侧栏知识库管理员行的 DOM 契约：OwnedKnowledgeFolder（项目 / bot）、KnowledgeGroup 非 drill 树与 drill 单库页。
 * 数据来自 `adapter.listLibrarians` 与本地共享缓存，变化事件 `knowledge.librariansChanged` 触发重查。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement, type ComponentProps, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { KnowledgeLibrarianSummary } from '@shuvix/chat-protocol/knowledge'

const mocks = vi.hoisted(() => ({
  appEvents: new Map<string, Set<() => void>>(),
  chat: {
    sessions: [] as Array<{
      id: string
      projectId?: string | null
      settings: { notebookPath?: string }
    }>,
    activeSessionId: null as string | null
  }
}))

vi.mock('@shuvix/chat-ui', async () => {
  const { useEffect, useRef } = await import('react')
  return {
    useAppEvent: (type: string, handler: () => void) => {
      const ref = useRef(handler)
      ref.current = handler
      useEffect(() => {
        const fn = (): void => ref.current()
        if (!mocks.appEvents.has(type)) mocks.appEvents.set(type, new Set())
        mocks.appEvents.get(type)!.add(fn)
        return () => {
          mocks.appEvents.get(type)?.delete(fn)
        }
      }, [type])
    },
    useChatStore: (selector: (s: typeof mocks.chat) => unknown) => selector(mocks.chat),
    useChatHost: () => ({ appearance: { focusMode: false } }),
    copyToClipboard: vi.fn()
  }
})

import { BotKnowledgeFolder, ProjectKnowledgeFolder } from './ProjectKnowledgeFolder'
import { KnowledgeGroup } from './KnowledgeGroup'
import type { KnowledgeGroupAdapter, KnowledgeListing } from './KnowledgeTreeView'
import { LIBRARY_KNOWLEDGE_BASE_PREFIX, type LibraryDrill } from './LibraryPage'
import { ContextMenuProvider } from '../contextmenu/ContextMenuProvider'
import { replaceLibrarianSummaries } from './librarianCache'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const summary = (
  bundle: string,
  sessionId: string,
  patch: Partial<KnowledgeLibrarianSummary> = {}
): KnowledgeLibrarianSummary => ({
  bundle,
  sessionId,
  title: 'Knowledge librarian',
  busy: false,
  queued: 0,
  updatedAt: 1,
  ...patch
})

const EMPTY_LISTING: KnowledgeListing = {
  entries: [],
  root: '/kb',
  userRoot: '/u',
  dirs: ['projects', 'projects/p1', 'knowledge/notes', 'knowledge/notes/sub', 'builtin/shuvix'],
  bundleNames: { 'builtin/shuvix': 'ShuviX' }
}

type Adapter = Omit<KnowledgeGroupAdapter, 'list' | 'open' | 'listLibrarians' | 'openLibrarian'> & {
  list: Mock<() => Promise<KnowledgeListing>>
  open: Mock<(path: string, title: string) => void>
  listLibrarians?: Mock<() => Promise<KnowledgeLibrarianSummary[]>>
  openLibrarian?: Mock<(sessionId: string) => void>
}

function makeAdapter(
  initial: KnowledgeLibrarianSummary[] = [],
  opts: { withList?: boolean; withOpen?: boolean } = {}
): Adapter {
  const a: Adapter = {
    list: vi.fn(async () => EMPTY_LISTING),
    open: vi.fn(),
    openFolder: vi.fn(),
    listLibrarians: opts.withList === false ? undefined : vi.fn(async () => initial),
    openLibrarian: opts.withOpen === false ? undefined : vi.fn()
  }
  return a
}

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function mount(node: ReactNode): void {
  const props: ComponentProps<typeof ContextMenuProvider> = {
    render: async () => null,
    children: node
  }
  act(() => root.render(createElement(ContextMenuProvider, props)))
}

function click(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

async function emitAppEvent(type: string): Promise<void> {
  await act(async () => {
    for (const fn of mocks.appEvents.get(type) ?? []) fn()
  })
  await flush()
}

const q = (sel: string): HTMLElement | null => container.querySelector<HTMLElement>(sel)
const qa = (sel: string): HTMLElement[] => [...container.querySelectorAll<HTMLElement>(sel)]
const rowFor = (bundle: string): HTMLElement | null =>
  q(`[data-knowledge-librarian-row="${bundle}"]`)

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false }
  })
})

beforeEach(() => {
  appEventsClear()
  mocks.chat.sessions = []
  mocks.chat.activeSessionId = null
  act(() => replaceLibrarianSummaries([]))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

function appEventsClear(): void {
  mocks.appEvents.clear()
}

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('UI-01..UI-04 OwnedKnowledgeFolder 管理员行', () => {
  it('UI-01 ProjectKnowledgeFolder 与 BotKnowledgeFolder 展开后画匹配 bundle 的行，点击只调 openLibrarian', async () => {
    for (const kind of ['project', 'bot'] as const) {
      const bundle = kind === 'project' ? 'projects/p1' : 'bots/bkey'
      const adapter = makeAdapter([summary(bundle, `ls-${kind}`)])
      mount(
        kind === 'project'
          ? createElement(ProjectKnowledgeFolder, {
              projectId: 'p1',
              adapter,
              enabled: true
            })
          : createElement(BotKnowledgeFolder, {
              botName: 'B',
              bundle,
              adapter,
              enabled: true
            })
      )
      await flush()
      const anchor = q(kind === 'project' ? '[data-project-knowledge]' : '[data-bot-knowledge]')!
      expect(anchor).not.toBeNull()
      // 未展开时折叠容器 0fr 且 listLibrarians 尚未查询
      expect((anchor.nextElementSibling as HTMLElement).style.gridTemplateRows).toBe('0fr')
      expect(adapter.listLibrarians).not.toHaveBeenCalled()
      click(anchor)
      await flush()
      const row = rowFor(bundle)
      expect(row).not.toBeNull()
      expect(row!.getAttribute('data-librarian-session-id')).toBe(`ls-${kind}`)
      const listCalls = adapter.list.mock.calls.length
      click(row!)
      await flush()
      expect(adapter.openLibrarian).toHaveBeenCalledTimes(1)
      expect(adapter.openLibrarian).toHaveBeenCalledWith(`ls-${kind}`)
      expect(adapter.open).not.toHaveBeenCalled()
      expect(adapter.list.mock.calls.length).toBe(listCalls)
      act(() => root.unmount())
      root = createRoot(container)
    }
  })

  it('UI-02 bundle 不匹配 / 无 openLibrarian / enabled=false 时展开也无行', async () => {
    const mismatch = makeAdapter([summary('projects/other', 'ls-other')])
    mount(
      createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter: mismatch, enabled: true })
    )
    await flush()
    click(q('[data-project-knowledge]')!)
    await flush()
    expect(qa('[data-knowledge-librarian-row]')).toHaveLength(0)
    act(() => root.unmount())
    act(() => replaceLibrarianSummaries([]))
    root = createRoot(container)

    const noOpen = makeAdapter([summary('projects/p1', 'ls1')], { withOpen: false })
    mount(
      createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter: noOpen, enabled: true })
    )
    await flush()
    click(q('[data-project-knowledge]')!)
    await flush()
    expect(qa('[data-knowledge-librarian-row]')).toHaveLength(0)
    act(() => root.unmount())
    act(() => replaceLibrarianSummaries([]))
    root = createRoot(container)

    const disabled = makeAdapter([summary('projects/p1', 'ls1')])
    mount(
      createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter: disabled, enabled: false })
    )
    await flush()
    click(q('[data-project-knowledge]')!)
    await flush()
    expect(disabled.listLibrarians).not.toHaveBeenCalled()
    expect(qa('[data-knowledge-librarian-row]')).toHaveLength(0)
  })

  it('UI-03 busy:true,queued:3 显示 busy 与 +3，否则都无；activeSessionId 命中时行高亮', async () => {
    const adapter = makeAdapter([summary('projects/p1', 'ls1', { busy: true, queued: 3 })])
    mount(createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter, enabled: true }))
    await flush()
    click(q('[data-project-knowledge]')!)
    await flush()
    expect(q('[data-librarian-busy]')).not.toBeNull()
    expect(q('[data-librarian-queued="3"]')?.textContent).toBe('+3')

    mocks.chat.activeSessionId = 'ls1'
    act(() =>
      replaceLibrarianSummaries([summary('projects/p1', 'ls1', { busy: false, queued: 0 })])
    )
    await flush()
    expect(q('[data-librarian-busy]')).toBeNull()
    expect(q('[data-librarian-queued]')).toBeNull()
    expect(rowFor('projects/p1')!.className).toContain('bg-bg-active/80')
  })

  it('UI-04 knowledge.librariansChanged 重查更新行；reject 回退空；无 listLibrarians 不查询；两文件夹在途合并一次', async () => {
    const adapter = makeAdapter([summary('projects/p1', 'ls1', { busy: false, queued: 1 })])
    mount(createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter, enabled: true }))
    await flush()
    click(q('[data-project-knowledge]')!)
    await flush()
    expect(q('[data-librarian-queued="1"]')).not.toBeNull()
    const callsAfterOpen = adapter.listLibrarians!.mock.calls.length

    adapter.listLibrarians!.mockResolvedValue([
      summary('projects/p1', 'ls1', { busy: true, queued: 2 })
    ])
    await emitAppEvent('knowledge.librariansChanged')
    expect(adapter.listLibrarians!.mock.calls.length).toBeGreaterThan(callsAfterOpen)
    expect(q('[data-librarian-queued="2"]')?.textContent).toBe('+2')
    expect(q('[data-librarian-busy]')).not.toBeNull()

    adapter.listLibrarians!.mockRejectedValue(new Error('host offline'))
    await emitAppEvent('knowledge.librariansChanged')
    expect(rowFor('projects/p1')).toBeNull()
    expect(q('[data-project-knowledge]')).not.toBeNull()

    // 未实现该查询的宿主回非数组兜底对象（如 iOS `{ success: false }`）：同样安全回退空列表
    adapter.listLibrarians!.mockResolvedValue({
      success: false
    } as unknown as KnowledgeLibrarianSummary[])
    await emitAppEvent('knowledge.librariansChanged')
    expect(rowFor('projects/p1')).toBeNull()

    // adapter 无 listLibrarians
    act(() => root.unmount())
    act(() => replaceLibrarianSummaries([]))
    root = createRoot(container)
    const noList = makeAdapter([], { withList: false })
    mount(
      createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter: noList, enabled: true })
    )
    await flush()
    click(q('[data-project-knowledge]')!)
    await flush()
    expect(noList.listLibrarians).toBeUndefined()

    // 两个展开文件夹并发拉同一 adapter 只调一次 listLibrarians
    act(() => root.unmount())
    act(() => replaceLibrarianSummaries([]))
    root = createRoot(container)
    let resolveList!: (v: KnowledgeLibrarianSummary[]) => void
    const slowList = vi.fn(() => new Promise<KnowledgeLibrarianSummary[]>((r) => (resolveList = r)))
    const shared: Adapter = {
      ...makeAdapter(),
      listLibrarians: slowList
    }
    mount(
      createElement(
        'div',
        null,
        createElement(ProjectKnowledgeFolder, { projectId: 'p1', adapter: shared, enabled: true }),
        createElement(BotKnowledgeFolder, {
          botName: 'B',
          bundle: 'bots/b',
          adapter: shared,
          enabled: true
        })
      )
    )
    await flush()
    expect(slowList).not.toHaveBeenCalled()
    act(() => {
      q('[data-project-knowledge]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      q('[data-bot-knowledge]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(slowList).toHaveBeenCalledTimes(1)
    resolveList([summary('projects/p1', 'ls-merge')])
    await flush()
    expect(q('[data-knowledge-librarian-row="projects/p1"]')).not.toBeNull()
  })
})

describe('UI-05 KnowledgeGroup 用户库 / 内置库 / drill 页', () => {
  const KG_LISTING: KnowledgeListing = {
    entries: [],
    root: '/kb',
    userRoot: '/u',
    dirs: ['knowledge/notes', 'knowledge/notes/sub', 'builtin/shuvix', 'projects', 'projects/p1'],
    bundleNames: { 'builtin/shuvix': 'ShuviX' }
  }

  it('非 drill：knowledge/notes 根下仅 1 个，不因 summary 子目录画 .../sub，builtin 与 projects summary 不画', async () => {
    const adapter = makeAdapter([
      summary('knowledge/notes', 'l-user'),
      summary('knowledge/notes/sub', 'l-sub'),
      summary('projects/p1', 'l-proj')
    ])
    adapter.list = vi.fn(async () => KG_LISTING)
    mount(createElement(KnowledgeGroup, { adapter }))
    await flush()
    click(q('[data-group="knowledge"] button')!)
    await flush()
    click(q('[data-knowledge-dir="knowledge/notes"]')!)
    await flush()
    expect(qa('[data-knowledge-librarian-row="knowledge/notes"]')).toHaveLength(1)
    expect(q('[data-knowledge-librarian-row="knowledge/notes/sub"]')).toBeNull()
    expect(q('[data-knowledge-librarian-row="builtin/shuvix"]')).toBeNull()
    expect(q('[data-knowledge-librarian-row="projects/p1"]')).toBeNull()
  })

  it('drill 单库页 scope=knowledge:knowledge/notes 顶部画 1 行匹配管理员', async () => {
    const adapter = makeAdapter([summary('knowledge/notes', 'l-user')])
    adapter.list = vi.fn(async () => KG_LISTING)
    const drill: LibraryDrill = {
      scope: `${LIBRARY_KNOWLEDGE_BASE_PREFIX}knowledge/notes`,
      onOpen: vi.fn()
    }
    mount(createElement(KnowledgeGroup, { adapter, drill }))
    await flush()
    const rows = qa('[data-knowledge-librarian-row="knowledge/notes"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].getAttribute('data-librarian-session-id')).toBe('l-user')
  })
})
