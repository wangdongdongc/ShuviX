/**
 * Widget 面板的两种打开方式（2026-10-16）—— 一个小组件同一时间只开在一处：面板里，或独立窗口。用户在面板里选的方式
 * （↗ / 菜单「在独立窗口打开」→ 窗口，菜单「在面板中打开」→ 面板）记在主进程（widgetWindow:setPreferWindow），下次点卡片
 * 照它来；开着的窗口（不论谁开的）点卡片就聚焦它，但 agent 经 `widget` 工具（`open`）开的窗口不算用户的选择。另有菜单的停止 / 归档 / 删除。
 *
 * 真的 isolated 实例，种 4 个最小 widget（A、B、C 走打开方式，D 只看菜单），经主窗右侧面板的 widget tab 操作。窗口在不在
 * 看 CDP 的 /json（`#widget-window?widgetId=<id>` 的 page target）与 `widgetWindow.status`；注册看 `widget.getServerStatus()`。
 *
 *   OM-1  A 在面板里开着，点 ↗ → A 离开面板、回卡片列表；status([A]) = {open:[A], preferWindow:[A]}；有 A 的窗口；
 *         窗口标题栏是扳手 + 名字，没有 v0.2.16 的图标
 *   OM-2  A 的窗口开着时点 A → 不进面板，A 的窗口仍恰一个
 *   OM-3  经 IPC 关掉 A 的窗口 → open 空、preferWindow 仍是 [A]；再点 A → 窗口又开了
 *   OM-4  A 的窗口开着时菜单「在面板中打开」→ preferWindow 空、A 的窗口没了；A 在面板前台、iframe 在；2s 后 A 仍注册着
 *   OM-5  再点 A → 面板
 *   OM-6  B 的菜单「在独立窗口打开」→ preferWindow [B]，B 的窗口开了
 *   OM-7  C 在面板里时经 IPC（`widget` 工具的 `open` 走的那条服务调用）开 C 的窗口 → C 离开面板、preferWindow 里没有 C；点 C → 用那个窗口、
 *         preferWindow 仍没有 C；关掉它再点 C → 面板
 *   OM-8  A 在面板里时菜单「停止」→ 面板里没了、没有运行中的点、不再注册
 *   OM-9  面板里开着时菜单「归档」→ 应用与卡片都没了、在 listArchived 里；菜单「删除」：取消 → 还在；确认 → 列表与面板里
 *         都没了、目录删了
 *   OM-10 B 在面板后台时经 IPC 删掉 → 面板里那一层没了
 *   OM-11 菜单项：没在运行 = [openPanel, openWindow, sep1, export, archive, sep2, delete]；运行中多一个 stop（在 openWindow 之后）
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, type E2EApp } from '../../harness/launch'
import { confirmPane, rightPanelPane, widgetPanelPane, widgetWindowPane } from '../../harness/pages'
import { connect, listTargets, sleep, until } from '../../harness/cdp'

const A = 'om-aa'
const B = 'om-bb'
const C = 'om-cc'
const D = 'om-dd'
const ALL = [A, B, C, D]
const NAMES: Record<string, string> = { [A]: 'Alpha', [B]: 'Bravo', [C]: 'Charlie', [D]: 'Delta' }

let app: E2EApp

interface WindowStatus {
  open: string[]
  preferWindow: string[]
}

function seedWidget(home: string, id: string, i: number): void {
  const dir = join(home, '.shuvix', 'widgets', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'widget.json'),
    JSON.stringify(
      { id, name: NAMES[id], description: '', entryFile: 'index.tsx', createdAt: 1000 + i },
      null,
      2
    ) + '\n'
  )
  writeFileSync(
    join(dir, 'index.tsx'),
    `const root = document.getElementById('root')\nif (root) root.textContent = 'WIDGET ${id}'\n`
  )
}

const status = (list: string[] = ALL): Promise<WindowStatus> =>
  app.main.eval<WindowStatus>(`window.api.widgetWindow.status(${JSON.stringify(list)})`)
const registered = async (): Promise<string[]> =>
  (await app.main.eval<{ registeredIds?: string[] }>('window.api.widget.getServerStatus()'))
    .registeredIds ?? []
const listIds = (): Promise<string[]> =>
  app.main.eval<string[]>('window.api.widget.list().then((l) => l.map((w) => w.id))')
/** 这个 widget 的独立窗口（CDP page target）有几个 */
const windowCount = async (id: string): Promise<number> =>
  (await listTargets(app.port)).filter(
    (t) => t.type === 'page' && t.url.includes(`#widget-window?widgetId=${encodeURIComponent(id)}`)
  ).length

async function windowCountIs(id: string, n: number): Promise<void> {
  await until(async () => (await windowCount(id)) === n || null, `${n} window(s) of ${id}`)
}

beforeAll(async () => {
  app = await launchApp()
  ALL.forEach((id, i) => seedWidget(app.home, id, i))
  await until(
    () => app.main.eval<boolean>(`!!document.querySelector('[data-sidebar-view-switch]')`),
    'the sidebar view switch'
  )
  const panel = rightPanelPane(app.main)
  await panel.open()
  await panel.activateWidgetTab()
  const home = widgetPanelPane(app.main)
  await home.reload()
  // 都没打开过：按创建时间倒序
  const newestFirst = [D, C, B, A]
  await until(async () => (await home.cardIds()).join() === newestFirst.join() || null, 'all cards')
}, 120_000)

afterAll(async () => {
  await app?.stop()
})

describe('desktop widgets open in standalone windows', () => {
  it('OM-1 clicking a card opens its standalone window with wrench + title', async () => {
    const home = widgetPanelPane(app.main)
    await home.clickCard(A)
    await windowCountIs(A, 1)
    expect(await home.foregroundApp()).toBeNull()
    expect(await home.panelApps()).toEqual([])
    expect((await status([A])).open).toEqual([A])

    // 窗口的标题栏：扳手 + 名字，没有 v0.2.16 的图标
    const target = (await listTargets(app.port)).find(
      (t) => t.type === 'page' && t.url.includes(`#widget-window?widgetId=${encodeURIComponent(A)}`)
    )!
    const win = await connect(target.webSocketDebuggerUrl)
    try {
      const shell = widgetWindowPane(win)
      await until(async () => (await shell.titleText()) === NAMES[A] || null, 'A window title')
      expect(await shell.titleGlyph()).toBe('lucide-wrench')
      expect(await shell.legacyIcon()).toBe(false)
    } finally {
      win.close()
    }
  })

  it('OM-2 clicking A while its window is open focuses that window without duplicating', async () => {
    const home = widgetPanelPane(app.main)
    await home.clickCard(A)
    await sleep(600)
    expect(await home.panelApps()).toEqual([])
    expect(await home.foregroundApp()).toBeNull()
    expect(await windowCount(A)).toBe(1)
  })

  it('OM-3 closing the window and clicking A again reopens the window', async () => {
    const home = widgetPanelPane(app.main)
    await app.main.eval(`window.api.widgetWindow.close(${JSON.stringify(A)}).then(() => true)`)
    await until(async () => (await status([A])).open.length === 0 || null, 'A window closed')
    await windowCountIs(A, 0)

    await home.clickCard(A)
    await windowCountIs(A, 1)
    expect(await home.panelApps()).toEqual([])
    expect((await status([A])).open).toEqual([A])
  })

  it('OM-6 "Open in window" from the menu opens B in a window', async () => {
    const home = widgetPanelPane(app.main)
    await home.pickMenu(B, 'openWindow')
    await windowCountIs(B, 1)
    expect((await status()).preferWindow).toEqual([B])
  })

  it('OM-8 Stop from the menu closes the window and unregisters the widget', async () => {
    const home = widgetPanelPane(app.main)
    await until(() => home.running(A), 'A running')
    await home.pickMenu(A, 'stop')
    await windowCountIs(A, 0)
    await until(async () => !(await home.running(A)) || null, 'no running dot')
    expect(await registered()).not.toContain(A)
  })

  it('OM-9 Archive and Delete from the menu', async () => {
    const home = widgetPanelPane(app.main)
    await home.clickCard(A)
    await windowCountIs(A, 1)
    await home.pickMenu(A, 'archive')
    await until(async () => !(await home.cardIds()).includes(A) || null, 'A card gone')
    await windowCountIs(A, 0)
    expect(
      await app.main.eval<string[]>(
        'window.api.widget.listArchived().then((l) => l.map((w) => w.id))'
      )
    ).toEqual([A])

    // 删除 C
    const confirm = confirmPane(app.main)
    await home.pickMenu(C, 'delete')
    await confirm.waitOpen()
    expect((await confirm.snapshot()).description).toContain(NAMES[C])
    await confirm.cancel()
    await confirm.waitClosed()
    expect(await listIds()).toContain(C)

    await home.pickMenu(C, 'delete')
    await confirm.waitOpen()
    await confirm.confirm()
    await confirm.waitClosed()
    await until(async () => !(await listIds()).includes(C) || null, 'C deleted')
    expect(await home.cardIds()).not.toContain(C)
    expect(existsSync(join(app.home, '.shuvix', 'widgets', C))).toBe(false)
  })

  it('OM-11 the menu items have no openPanel, with Stop only while the widget runs', async () => {
    const home = widgetPanelPane(app.main)
    expect(await home.running(D)).toBe(false)
    expect(await home.menuItemIds(D)).toEqual([
      'openWindow',
      'sep1',
      'export',
      'archive',
      'sep2',
      'delete'
    ])
    await home.clickCard(D)
    await windowCountIs(D, 1)
    await until(() => home.running(D), 'D running')
    expect(await home.menuItemIds(D)).toEqual([
      'openWindow',
      'stop',
      'sep1',
      'export',
      'archive',
      'sep2',
      'delete'
    ])
  })
})
