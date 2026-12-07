// @vitest-environment jsdom
/**
 * SessionGroup 的导航行（`nav`，手机布局的顶层列表）：组头不再就地展开，点它是「进这一组」。
 *
 *   SG-1/2  `data-group-nav` = 这一组的 key，行尾是会话数（0 / 没给不画）与一个箭头
 *   SG-3    点组头调 `nav.onOpen`，不调 `onToggle`
 *   SG-4    正文不画（折叠与否都一样）
 *   SG-5/6  没有「+」、没有 ⋮；右键组头照旧开菜单
 *   SG-7    `temp` 形态给了 nav 也画成一行（对话气泡图标），不再是摊开的分节
 *   SG-8    `bot` 形态：自带的头像、名字、会话数、箭头
 *   SG-9    项目的导航行永远画合上的文件夹
 *   SG-10/11 不给 nav：与原来一样（项目可折叠、有「+」；temp 是摊开的分节）
 *   SG-12   导航行不画「当前会话所在的组」那层底色；不给 nav 的组照旧画
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import { SessionGroup, type SessionGroupProps } from './SessionGroup'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

function render(props: Partial<SessionGroupProps>): void {
  act(() =>
    root.render(
      createElement(
        SessionGroup,
        { label: 'Proj', variant: 'project', ...props } as SessionGroupProps,
        createElement('div', { 'data-child': '' })
      )
    )
  )
}

const header = (): HTMLElement => container.querySelector<HTMLElement>('[data-group]')!
const headerButton = (): HTMLButtonElement | null =>
  header().querySelector<HTMLButtonElement>(':scope > button:not([data-group-add])')
const count = (): HTMLElement | null => container.querySelector<HTMLElement>('[data-group-count]')
const chevron = (): Element | null => container.querySelector('svg.lucide-chevron-right')
const child = (): Element | null => container.querySelector('[data-child]')
const menuButton = (): Element | null =>
  container.querySelector(`button[aria-label="${en.sidebar.moreActions}"]`)
const contextMenu = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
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
})

describe('SessionGroup nav rows', () => {
  it('SG-1 a project nav row carries its key, the count and a chevron', () => {
    render({ nav: { key: 'p1', count: 3, onOpen: () => {} } })
    expect(container.querySelector('[data-group="project"][data-group-nav="p1"]')).toBe(header())
    expect(count()!.textContent).toBe('3')
    expect(chevron()).not.toBeNull()
    expect(header().contains(chevron())).toBe(true)
    expect(header().textContent).toContain('Proj')
  })

  it.each<[string, number | undefined]>([
    ['0', 0],
    ['omitted', undefined]
  ])('SG-2 count %s: no count, the chevron stays', (_label, value) => {
    render({ nav: { key: 'p1', count: value, onOpen: () => {} } })
    expect(count()).toBeNull()
    expect(chevron()).not.toBeNull()
  })

  it('SG-3 clicking the header opens the group and does not toggle it', () => {
    const onOpen = vi.fn()
    const onToggle = vi.fn()
    render({ nav: { key: 'p1', count: 3, onOpen }, onToggle })
    act(() => headerButton()!.click())
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onToggle).not.toHaveBeenCalled()
  })

  it.each<[string, boolean]>([
    ['collapsed', true],
    ['expanded', false]
  ])('SG-4 %s: the children are not mounted', (_label, collapsed) => {
    render({ nav: { key: 'p1', onOpen: () => {} }, collapsed })
    expect(child()).toBeNull()
  })

  it('SG-5 a nav row has no add button', () => {
    render({ nav: { key: 'p1', onOpen: () => {} }, onAdd: vi.fn(), addLabel: 'New chat' })
    expect(container.querySelector('[data-group-add]')).toBeNull()
    expect(container.querySelector('[data-has-add]')).toBeNull()
  })

  it('SG-6 a nav row has no ⋮ button, but a context menu on the header still opens the menu', () => {
    const onMenu = vi.fn()
    render({ nav: { key: 'p1', onOpen: () => {} }, onMenu })
    expect(menuButton()).toBeNull()
    contextMenu(header())
    expect(onMenu).toHaveBeenCalledTimes(1)
  })

  it('SG-7 a temp nav row is a row with a chat-bubble icon, not a flat section', () => {
    const onOpen = vi.fn()
    render({ variant: 'temp', label: 'Chats', nav: { key: '__no_project__', count: 2, onOpen } })
    const row = container.querySelector<HTMLElement>('[data-group="temp"][data-group-nav]')
    expect(row).not.toBeNull()
    expect(row!.getAttribute('data-group-nav')).toBe('__no_project__')
    expect(row!.querySelector('button')).not.toBeNull()
    expect(row!.querySelector('svg.lucide-message-square')).not.toBeNull()
    expect(row!.classList.contains('sb-section')).toBe(false)
    expect(count()!.textContent).toBe('2')
    act(() => headerButton()!.click())
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(child()).toBeNull()
  })

  it('SG-8 a bot nav row keeps its own icon, the label, the count and the chevron', () => {
    render({
      variant: 'bot',
      label: 'Scout',
      icon: createElement('span', { 'data-avatar': '' }),
      nav: { key: 'bot:scout', count: 4, onOpen: () => {} }
    })
    expect(container.querySelector('[data-group="bot"][data-group-nav="bot:scout"]')).not.toBeNull()
    expect(header().querySelector('[data-avatar]')).not.toBeNull()
    expect(header().textContent).toContain('Scout')
    expect(count()!.textContent).toBe('4')
    expect(chevron()).not.toBeNull()
  })

  it('SG-9 a project nav row draws the closed folder even when not collapsed', () => {
    render({ nav: { key: 'p1', onOpen: () => {} }, collapsed: false })
    expect(header().querySelector('svg.lucide-folder-closed')).not.toBeNull()
    expect(header().querySelector('svg.lucide-folder-open')).toBeNull()
  })
})

describe('SessionGroup without nav (desktop)', () => {
  it('SG-10 a project group: no nav anchors, children mounted, add button, click toggles', () => {
    const onToggle = vi.fn()
    const onAdd = vi.fn()
    render({ collapsed: false, onToggle, onAdd, addLabel: 'New chat', onMenu: vi.fn() })
    expect(container.querySelector('[data-group-nav]')).toBeNull()
    expect(chevron()).toBeNull()
    expect(count()).toBeNull()
    expect(child()).not.toBeNull()
    expect(container.querySelector('[data-group-add]')).not.toBeNull()
    expect(menuButton()).not.toBeNull()
    expect(header().querySelector('svg.lucide-folder-open')).not.toBeNull()
    act(() => headerButton()!.click())
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onAdd).not.toHaveBeenCalled()
  })

  it('SG-11 a temp group: a flat section with no button wrapper, children mounted', () => {
    render({ variant: 'temp', label: 'Chats' })
    const section = container.querySelector<HTMLElement>('[data-group="temp"]')!
    expect(section.classList.contains('sb-section')).toBe(true)
    expect(section.hasAttribute('data-group-nav')).toBe(false)
    expect(section.querySelector('button')).toBeNull()
    expect(section.querySelector('svg')).toBeNull()
    expect(child()).not.toBeNull()
  })
})

describe('SessionGroup: the active-group tint', () => {
  /** 组头外面那一层（底色画在它上面） */
  const box = (): HTMLElement => header().parentElement!

  it.each<[string, Partial<SessionGroupProps>]>([
    ['project', { variant: 'project', nav: { key: 'p1', count: 2, onOpen: () => {} } }],
    ['bot', { variant: 'bot', nav: { key: 'bot:scout', onOpen: () => {} } }],
    ['chats', { variant: 'temp', nav: { key: '__no_project__', onOpen: () => {} } }]
  ])('SG-12 an active %s nav row draws no tint', (_label, props) => {
    render({ active: true, ...props })
    expect(box().classList.contains('bg-bg-primary/30')).toBe(false)
  })

  it('SG-12 an active group without nav still draws the tint; an inactive one does not', () => {
    render({ active: true })
    expect(box().classList.contains('bg-bg-primary/30')).toBe(true)
    render({ active: false })
    expect(box().classList.contains('bg-bg-primary/30')).toBe(false)
  })
})

describe('SessionGroup: touch / no-hover action visibility & click isolation', () => {
  const addButton = (): HTMLButtonElement | null =>
    container.querySelector<HTMLButtonElement>('[data-group-add]')

  it('SG-1 collapsible group hides actions when collapsed & inactive, and keeps them lightly visible when expanded or active', () => {
    // Collapsed & inactive -> opacity-0 + group-hover/header:opacity-100
    render({
      variant: 'project',
      collapsed: true,
      active: false,
      onAdd: vi.fn(),
      addLabel: 'New chat',
      onMenu: vi.fn()
    })
    expect(addButton()!.classList.contains('opacity-0')).toBe(true)
    expect(addButton()!.classList.contains('group-hover/header:opacity-100')).toBe(true)
    expect(menuButton()!.classList.contains('opacity-0')).toBe(true)
    expect(menuButton()!.classList.contains('group-hover/header:opacity-100')).toBe(true)

    // Expanded & inactive -> no opacity-0 (lightly visible at rest)
    render({
      variant: 'project',
      collapsed: false,
      active: false,
      onAdd: vi.fn(),
      addLabel: 'New chat',
      onMenu: vi.fn()
    })
    expect(addButton()!.classList.contains('opacity-0')).toBe(false)
    expect(addButton()!.classList.contains('opacity-50')).toBe(true)
    expect(menuButton()!.classList.contains('opacity-0')).toBe(false)
    expect(menuButton()!.classList.contains('opacity-45')).toBe(true)

    // Collapsed & active -> no opacity-0 (lightly visible at rest)
    render({
      variant: 'project',
      collapsed: true,
      active: true,
      onAdd: vi.fn(),
      addLabel: 'New chat',
      onMenu: vi.fn()
    })
    expect(addButton()!.classList.contains('opacity-0')).toBe(false)
    expect(addButton()!.classList.contains('opacity-50')).toBe(true)
    expect(menuButton()!.classList.contains('opacity-0')).toBe(false)
    expect(menuButton()!.classList.contains('opacity-45')).toBe(true)
  })

  it('SG-2 flat section headers show + lightly on temp (hiding redundant ⋮) and show ⋮ lightly on section without onAdd', () => {
    // temp with onAdd + onMenu -> + lightly visible, ⋮ hidden until hover
    render({
      variant: 'temp',
      label: 'Chats',
      onAdd: vi.fn(),
      addLabel: 'New chat',
      onMenu: vi.fn()
    })
    expect(addButton()).not.toBeNull()
    expect(addButton()!.classList.contains('opacity-0')).toBe(false)
    expect(addButton()!.classList.contains('opacity-55')).toBe(true)
    expect(menuButton()).not.toBeNull()
    expect(menuButton()!.classList.contains('opacity-0')).toBe(true)
    expect(menuButton()!.classList.contains('group-hover/header:opacity-100')).toBe(true)

    // section without onAdd -> no +, ⋮ lightly visible at rest
    render({
      variant: 'section',
      label: 'Projects',
      onMenu: vi.fn()
    })
    expect(addButton()).toBeNull()
    expect(menuButton()).not.toBeNull()
    expect(menuButton()!.classList.contains('opacity-0')).toBe(false)
    expect(menuButton()!.classList.contains('opacity-45')).toBe(true)
  })

  it('SG-3 toggle / add / menu / contextmenu callbacks and click propagation isolation across modes', () => {
    const onToggle = vi.fn()
    const onAdd = vi.fn()
    const onMenu = vi.fn()

    // Collapsible group
    render({
      variant: 'project',
      collapsed: false,
      onToggle,
      onAdd,
      addLabel: 'New chat',
      onMenu
    })

    act(() => headerButton()!.click())
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onAdd).not.toHaveBeenCalled()
    expect(onMenu).not.toHaveBeenCalled()

    act(() => addButton()!.click())
    expect(onAdd).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onMenu).not.toHaveBeenCalled()

    act(() => (menuButton() as HTMLButtonElement).click())
    expect(onMenu).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onAdd).toHaveBeenCalledTimes(1)

    contextMenu(header())
    expect(onMenu).toHaveBeenCalledTimes(2)

    // Flat section with parent click handler to verify stopPropagation
    const parentClick = vi.fn()
    const flatAdd = vi.fn()
    const flatMenu = vi.fn()
    const flatProps: Partial<SessionGroupProps> = {
      variant: 'temp',
      label: 'Chats',
      onAdd: flatAdd,
      addLabel: 'New chat',
      onMenu: flatMenu
    }
    act(() =>
      root.render(
        createElement(
          'div',
          { onClick: parentClick },
          createElement(
            SessionGroup,
            flatProps as SessionGroupProps,
            createElement('div', { 'data-child': '' })
          )
        )
      )
    )

    act(() => addButton()!.click())
    expect(flatAdd).toHaveBeenCalledTimes(1)
    expect(parentClick).not.toHaveBeenCalled()

    act(() => (menuButton() as HTMLButtonElement).click())
    expect(flatMenu).toHaveBeenCalledTimes(1)
    expect(parentClick).not.toHaveBeenCalled()

    contextMenu(header())
    expect(flatMenu).toHaveBeenCalledTimes(2)

    // Nav mode regression
    const navOpen = vi.fn()
    const navToggle = vi.fn()
    const navMenu = vi.fn()
    render({
      variant: 'project',
      nav: { key: 'p1', count: 2, onOpen: navOpen },
      onToggle: navToggle,
      onAdd: vi.fn(),
      onMenu: navMenu
    })
    expect(addButton()).toBeNull()
    expect(menuButton()).toBeNull()
    act(() => headerButton()!.click())
    expect(navOpen).toHaveBeenCalledTimes(1)
    expect(navToggle).not.toHaveBeenCalled()
    contextMenu(header())
    expect(navMenu).toHaveBeenCalledTimes(1)
  })
})
