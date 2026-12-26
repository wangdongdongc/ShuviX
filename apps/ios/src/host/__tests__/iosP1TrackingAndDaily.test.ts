/**
 * iOS 宿主 Tracking & Daily Reports 桥接单测（TRK-IOS-01..03 / DLY-IOS-01..03）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { DAILY_PROJECT_ID, localDayKey } from '@shuvix/chat-protocol/dailyNotes'
import { TRACKING_PROJECT_ID } from '@shuvix/chat-protocol/trackingNotes'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const SETTINGS_FILE = 'ios-settings.json'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  let status: SandboxStatus = { phase: 'idle' }

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn<() => Promise<unknown>>(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn<() => Promise<void>>(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn<() => Promise<void>>(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    driver,
    resetSqlite: vi.fn(),
    reset() {
      files.clear()
      this.resetSqlite.mockReset()
      status = { phase: 'idle' }
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.files.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.files.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.files.delete(relPath)
  }),
  listHostDir: vi.fn(async (relPath = '') => {
    const normalized = relPath.replace(/^\/+|\/+$/g, '')
    const prefix = normalized ? `${normalized}/` : ''
    const seen = new Map<string, boolean>()
    for (const key of mocks.files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash < 0) {
        if (!seen.has(rest)) seen.set(rest, false)
      } else {
        seen.set(rest.slice(0, slash), true)
      }
    }
    return [...seen.entries()]
      .map(([name, isDirectory]) => ({ name, isDirectory }))
      .sort((a, b) => a.name.localeCompare(b.name))
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))
vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: mocks.resetSqlite
}))

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function seedSettings(settings: Record<string, string>): void {
  mocks.files.set(SETTINGS_FILE, JSON.stringify(settings))
}

function dayOffset(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return localDayKey(d)
}

beforeEach(() => {
  mocks.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

// ── Tracking ───────────────────────────────────────────────────────────────────

describe('createIosWindowApi · Tracking', () => {
  it('TRK-IOS-01 tracking.list() 过滤非法文件 & tracking.openNote() 创建/复用会话并拒绝非法路径', async () => {
    mocks.files.set(
      'tracking/release-v2.md',
      ['---', 'shuvix: track v1', 'status: active', '---', '', '# 发布 v2', '', '- 准备就绪'].join(
        '\n'
      )
    )
    mocks.files.set('tracking/.hidden.md', '# Hidden')
    mocks.files.set('tracking/readme.txt', 'not md')

    const api = await createApi()

    const items = await api.tracking.list()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      fileName: 'release-v2.md',
      title: '发布 v2',
      status: 'active',
      latest: '准备就绪'
    })

    const note1 = await api.tracking.openNote({ fileName: 'release-v2.md' })
    expect(note1.projectId).toBe(TRACKING_PROJECT_ID)
    expect(note1.settings.notebookPath).toBe('release-v2.md')

    // 重复打开复用既有会话
    const note2 = await api.tracking.openNote({ fileName: 'release-v2.md' })
    expect(note2.id).toBe(note1.id)

    // 非法文件名或不存在文件抛错
    for (const bad of ['../escape.md', 'sub/a.md', '.hidden.md', 'readme.txt', 'missing.md']) {
      await expect(api.tracking.openNote({ fileName: bad }), bad).rejects.toThrow()
    }
  })

  it('TRK-IOS-02 files.read / files.write 读写跟踪项笔记、300ms 防抖广播与路径隔离 fail-closed', async () => {
    mocks.files.set('tracking/a.md', '---\nshuvix: track v1\nstatus: active\n---\n\n# Item A\n')
    mocks.files.set('tracking/b.md', '---\nshuvix: track v1\nstatus: active\n---\n\n# Item B\n')
    mocks.files.set('escape.md', 'outside')

    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const note = await api.tracking.openNote({ fileName: 'a.md' })

    const initialRead = await api.files.read({ sessionId: note.id, path: 'a.md' })
    expect(initialRead.kind).toBe('text')
    if (initialRead.kind === 'text') expect(initialRead.content).toContain('# Item A')

    // 连续两次写盘在 300ms 内合并为 1 次 tracking.changed 广播
    vi.useFakeTimers()
    expect(
      await api.files.write({
        sessionId: note.id,
        path: 'a.md',
        content: '---\nshuvix: track v1\nstatus: active\n---\n\n# Item A v1\n'
      })
    ).toEqual({ ok: true })
    vi.advanceTimersByTime(150)
    expect(events.filter((e) => e.type === 'tracking.changed')).toHaveLength(0)

    expect(
      await api.files.write({
        sessionId: note.id,
        path: 'a.md',
        content: '---\nshuvix: track v1\nstatus: active\n---\n\n# Item A v2\n'
      })
    ).toEqual({ ok: true })
    vi.advanceTimersByTime(299)
    expect(events.filter((e) => e.type === 'tracking.changed')).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(events.filter((e) => e.type === 'tracking.changed')).toHaveLength(1)
    vi.useRealTimers()

    const afterRead = await api.files.read({ sessionId: note.id, path: 'a.md' })
    expect(afterRead.kind).toBe('text')
    if (afterRead.kind === 'text') expect(afterRead.content).toContain('# Item A v2')

    // 其他跟踪项与越界路径 fail-closed，不改盘、不广播
    events.length = 0
    for (const badPath of ['b.md', '../escape.md', 'tracking/b.md', '.hidden.md']) {
      const r = await api.files.read({ sessionId: note.id, path: badPath })
      expect(r.kind, `read ${badPath}`).toBe('error')
      const w = await api.files.write({ sessionId: note.id, path: badPath, content: 'hack' })
      expect(w.ok, `write ${badPath}`).toBe(false)
    }
    expect(mocks.files.get('tracking/b.md')).toContain('# Item B')
    expect(mocks.files.get('escape.md')).toBe('outside')
    expect(events.filter((e) => e.type === 'tracking.changed')).toHaveLength(0)
    off()
  })

  it('TRK-IOS-03 tracking.setStatus() 跨重启持久化与幂等 + tracking.deleteItem() 联动清理会话与文件', async () => {
    mocks.files.set(
      'tracking/task.md',
      '---\nshuvix: track v1\nstatus: active\n---\n\n# Track Task\n'
    )

    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    // 改状态广播 tracking.changed
    await expect(
      api.tracking.setStatus({ fileName: 'task.md', status: 'waiting' })
    ).resolves.toEqual({ changed: true })
    expect(events.filter((e) => e.type === 'tracking.changed')).toHaveLength(1)

    // 幂等返回 { changed: false } 且不再广播
    events.length = 0
    await expect(
      api.tracking.setStatus({ fileName: 'task.md', status: 'waiting' })
    ).resolves.toEqual({ changed: false })
    expect(events.filter((e) => e.type === 'tracking.changed')).toHaveLength(0)
    off()

    // 跨重启重建 createIosWindowApi()，读出新状态
    const api2 = await createApi()
    expect((await api2.tracking.list()).find((i) => i.fileName === 'task.md')?.status).toBe(
      'waiting'
    )

    // 打开笔记本会话后 deleteItem，验证先清理会话再删文件并广播
    const note = await api2.tracking.openNote({ fileName: 'task.md' })
    expect(await api2.session.getById(note.id)).not.toBeNull()

    const events2: AppEvent[] = []
    const off2 = api2.events.subscribe((ev) => events2.push(ev))
    const del = await api2.tracking.deleteItem({ fileName: 'task.md' })
    expect(del).toEqual({ deleted: true, sessionId: note.id })
    expect(await api2.session.getById(note.id)).toBeNull()
    expect(mocks.files.has('tracking/task.md')).toBe(false)
    expect(await api2.tracking.list()).toEqual([])
    expect(events2.some((e) => e.type === 'tracking.changed')).toBe(true)
    off2()
  })
})

// ── Daily Reports ──────────────────────────────────────────────────────────────

describe('createIosWindowApi · Daily Reports', () => {
  it('DLY-IOS-01 calendar.openReport() 模板优先级、zh/en 内置模板、复用幂等与非法/未来日期拒绝', async () => {
    const today = dayOffset(0)
    const yesterday = dayOffset(-1)
    const future = dayOffset(5)

    // 1. 中文内置模板建档与复用幂等
    seedSettings({ 'general.language': 'zh' })
    const apiZh = await createApi()
    const zhEvents: AppEvent[] = []
    const offZh = apiZh.events.subscribe((ev) => zhEvents.push(ev))

    const s1 = await apiZh.calendar.openReport({ day: today })
    expect(s1.projectId).toBe(DAILY_PROJECT_ID)
    expect(s1.settings.notebookPath).toBe(`${today}.md`)
    expect(mocks.files.get(`daily/${today}.md`)).toContain('## 今天做了什么')
    expect(zhEvents.filter((e) => e.type === 'daily.changed')).toHaveLength(1)

    // 修改内容后再次打开复用既有会话，不覆盖内容也不重复广播
    mocks.files.set(`daily/${today}.md`, '## 今天做了什么\n- 已写内容\n')
    const apiZh2 = await createApi()
    const zhEvents2: AppEvent[] = []
    const offZh2 = apiZh2.events.subscribe((ev) => zhEvents2.push(ev))
    const s2 = await apiZh2.calendar.openReport({ day: today })
    expect(s2.id).toBe(s1.id)
    expect(mocks.files.get(`daily/${today}.md`)).toContain('已写内容')
    expect(zhEvents2.filter((e) => e.type === 'daily.changed')).toHaveLength(0)

    // 非法日期与未来日期拒绝抛错
    for (const badDay of ['2026-02-30', 'bad', future]) {
      await expect(apiZh2.calendar.openReport({ day: badDay }), badDay).rejects.toThrow()
    }
    offZh()
    offZh2()

    // 2. 英文内置模板建档
    mocks.reset()
    seedSettings({ 'general.language': 'en' })
    const apiEn = await createApi()
    await apiEn.calendar.openReport({ day: yesterday })
    expect(mocks.files.get(`daily/${yesterday}.md`)).toContain('## What I did today')

    // 3. 存在 _template.md 时优先按之建档
    mocks.reset()
    mocks.files.set('daily/_template.md', '## Custom Daily Template\n- standup\n')
    const apiTpl = await createApi()
    await apiTpl.calendar.openReport({ day: today })
    expect(mocks.files.get(`daily/${today}.md`)).toBe('## Custom Daily Template\n- standup\n')
  })

  it('DLY-IOS-02 reportDaysInMonth / reportOnDay 与 files.read/write 防抖广播及越界路径 fail-closed', async () => {
    const today = dayOffset(0)
    const [yearStr, monthStr] = today.split('-')
    const year = Number(yearStr)
    const month = Number(monthStr)
    const otherDay = dayOffset(-1)
    mocks.files.set(`daily/${otherDay}.md`, '## 今天做了什么\n- 昨日事项\n')
    mocks.files.set('secret.md', 'top secret')

    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const note = await api.calendar.openReport({ day: today })
    expect(await api.calendar.reportDaysInMonth({ year, month })).toContain(today)
    expect(await api.calendar.reportOnDay({ day: today })).toMatchObject({ excerpt: '' })

    const read1 = await api.files.read({ sessionId: note.id, path: `${today}.md` })
    expect(read1.kind).toBe('text')

    // 写入日报后 300ms 防抖广播 daily.changed，并反映最新摘录
    events.length = 0
    vi.useFakeTimers()
    expect(
      await api.files.write({
        sessionId: note.id,
        path: `${today}.md`,
        content: '---\nshuvix: daily v1\n---\n\n## 今天做了什么\n- 完成了日报单测\n- 校验防抖广播\n'
      })
    ).toEqual({ ok: true })
    expect(events.filter((e) => e.type === 'daily.changed')).toHaveLength(0)
    vi.advanceTimersByTime(300)
    expect(events.filter((e) => e.type === 'daily.changed')).toHaveLength(1)
    vi.useRealTimers()

    expect(await api.calendar.reportOnDay({ day: today })).toMatchObject({
      excerpt: '完成了日报单测 · 校验防抖广播'
    })

    // 路径不匹配（其他日期文件 / ../ 穿越）fail-closed
    events.length = 0
    for (const badPath of [`${otherDay}.md`, '../secret.md', 'daily/secret.md']) {
      const r = await api.files.read({ sessionId: note.id, path: badPath })
      expect(r.kind, `read ${badPath}`).toBe('error')
      const w = await api.files.write({ sessionId: note.id, path: badPath, content: 'hack' })
      expect(w.ok, `write ${badPath}`).toBe(false)
    }
    expect(mocks.files.get(`daily/${otherDay}.md`)).toContain('昨日事项')
    expect(mocks.files.get('secret.md')).toBe('top secret')
    expect(events.filter((e) => e.type === 'daily.changed')).toHaveLength(0)
    off()
  })

  it('DLY-IOS-03 calendar.deleteReport() 清理打开中的笔记本会话与文件并广播，允许删除预置未来日期文件', async () => {
    const today = dayOffset(0)
    const future = dayOffset(10)
    mocks.files.set(`daily/${future}.md`, '## Future pre-seeded\n- plan\n')

    const api = await createApi()
    const note = await api.calendar.openReport({ day: today })
    expect(await api.session.getById(note.id)).not.toBeNull()

    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const delToday = await api.calendar.deleteReport({ day: today })
    expect(delToday).toEqual({ deleted: true, sessionId: note.id })
    expect(await api.session.getById(note.id)).toBeNull()
    expect(mocks.files.has(`daily/${today}.md`)).toBe(false)
    expect(events.filter((e) => e.type === 'daily.changed')).toHaveLength(1)

    // 预置未来日期日报也可成功删除
    events.length = 0
    const delFuture = await api.calendar.deleteReport({ day: future })
    expect(delFuture).toEqual({ deleted: true, sessionId: null })
    expect(mocks.files.has(`daily/${future}.md`)).toBe(false)
    expect(events.filter((e) => e.type === 'daily.changed')).toHaveLength(1)
    off()
  })
})
