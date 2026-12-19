/**
 * dailyNotes —— 日历上「那一天的日报」：哪些天写了、那天的摘录、打开那天（第一次打开才按模板建）。
 *
 * dao / sessionService 是替身；**fs 是真的** —— 「是不是那一天的日报文件」「目录还没有」
 * 「用户的模板在不在」都只有真目录测得出来。日报目录挂在每个用例各自的随机临时根下，默认不存在。
 * 日期一律用过去的日子：未来的日子不能写（DS-6），而测试不能依赖今天是哪天。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAILY_PROJECT_ID, localDayKey } from '@shuvix/chat-protocol/dailyNotes'
import type { Project, Session } from '../../types'

const tmp = vi.hoisted(() => ({ base: '' }))
const dailyDir = (): string => join(tmp.base, 'daily')

vi.mock('../../utils/paths', () => ({
  getDefaultDailyDir: () => `${tmp.base}/daily`
}))
vi.mock('../../i18n', () => ({
  t: (key: string, opts?: { day?: string }) => (opts?.day ? `${key}:${opts.day}` : key)
}))
const projects = vi.hoisted(() => new Map<string, Project>())
vi.mock('../projectService', () => ({
  projectService: {
    ensureProject: vi.fn(
      async (params: { id: string; name?: string; path?: string }): Promise<Project> => {
        const existing = projects.get(params.id)
        if (existing) {
          const next = {
            ...existing,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.path !== undefined ? { path: params.path } : {}),
            updatedAt: existing.updatedAt + 1
          }
          projects.set(params.id, next)
          return next
        }
        const now = Date.now()
        const created: Project = {
          id: params.id,
          name: params.name ?? '',
          path: params.path ?? '',
          systemPrompt: '',
          settings: {},
          archivedAt: 0,
          createdAt: now,
          updatedAt: now
        }
        projects.set(params.id, created)
        return created
      }
    )
  }
}))
vi.mock('../../dao/sessionDao', () => ({
  sessionDao: { findByProjectAndNotebookPath: vi.fn() }
}))
vi.mock('../sessionService', () => ({
  sessionService: {
    create: vi.fn((p: Record<string, unknown> | undefined) => ({ id: 's-daily', ...p }))
  }
}))

import { sessionDao } from '../../dao/sessionDao'
import { appEventBus } from '../../utils/appEventBus'
import { sessionService } from '../sessionService'
import { projectService } from '../projectService'
import {
  ensureDailyDir,
  ensureDailyProject,
  openReport,
  reportDaysInMonth,
  reportOnDay
} from '../dailyNotes'

const publish = vi.spyOn(appEventBus, 'publish')

const DAY = '2025-03-14'
const fileOf = (day: string): string => join(dailyDir(), `${day}.md`)
const put = (name: string, text: string): void => {
  mkdirSync(dailyDir(), { recursive: true })
  writeFileSync(join(dailyDir(), name), text)
}
const dailyRow = (over: Partial<Project> = {}): Project => ({
  id: DAILY_PROJECT_ID,
  name: 'Daily',
  path: dailyDir(),
  systemPrompt: '',
  settings: {},
  archivedAt: 0,
  createdAt: 1,
  updatedAt: 1,
  ...over
})
const sessionRow = (over: Partial<Session> = {}): Session =>
  ({
    id: 'sess-1',
    title: '修日历',
    projectId: null,
    parentId: null,
    settings: {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    ...over
  }) as Session

beforeEach(() => {
  vi.clearAllMocks()
  projects.clear()
  tmp.base = join(tmpdir(), `shuvix-daily-${process.pid}-${Math.random().toString(36).slice(2)}`)
  vi.mocked(sessionDao.findByProjectAndNotebookPath).mockReturnValue(undefined)
})

afterEach(() => {
  rmSync(tmp.base, { recursive: true, force: true })
})

describe('哪些天写了 / 那天写了什么', () => {
  it('DS-1 目录还没有：一天也没有；查询不建目录', () => {
    expect(reportDaysInMonth(2025, 3)).toEqual([])
    expect(reportOnDay(DAY)).toBeNull()
    expect(existsSync(dailyDir())).toBe(false)
  })

  it('DS-2 reportDaysInMonth 只认这个月的 `YYYY-MM-DD.md` 普通文件，按日期排好', () => {
    put('2025-03-14.md', '')
    put('2025-03-02.md', '')
    put('2025-04-01.md', '')
    put('_template.md', '')
    put('2025-03-20.md.partial', '')
    mkdirSync(join(dailyDir(), '2025-03-05.md'))
    expect(reportDaysInMonth(2025, 3)).toEqual(['2025-03-02', '2025-03-14'])
    expect(reportDaysInMonth(2025, 4)).toEqual(['2025-04-01'])
  })

  it('DS-3 reportOnDay：只有模板时摘录为空串；写了就回摘录；都带文件路径；不是日子的入参回 null', () => {
    put(`${DAY}.md`, '---\nshuvix: daily v1\n---\n\n## 完成\n\n- \n')
    expect(reportOnDay(DAY)).toEqual({ excerpt: '', path: fileOf(DAY) })
    put(`${DAY}.md`, '## 完成\n\n- 修好了圆点\n')
    expect(reportOnDay(DAY)).toEqual({ excerpt: '修好了圆点', path: fileOf(DAY) })
    expect(reportOnDay('../x')).toBeNull()
  })
})

describe('打开那一天', () => {
  it('DS-4 第一次打开：按内置模板建文件（目录一并建）、经共享 ensureProject 建隐藏项目、建笔记本会话（文件名 / 标题），广播一次 daily.changed', async () => {
    const session = await openReport(DAY)

    const text = readFileSync(fileOf(DAY), 'utf8')
    expect(text.startsWith('---\nshuvix: daily v1\n---\n')).toBe(true)
    expect(text).toContain('## daily.template.done')
    expect(text.match(/^## /gm)).toHaveLength(1)

    expect(projectService.ensureProject).toHaveBeenCalledWith({
      id: DAILY_PROJECT_ID,
      name: 'Daily',
      path: dailyDir()
    })
    expect(projects.get(DAILY_PROJECT_ID)).toMatchObject({
      id: DAILY_PROJECT_ID,
      path: dailyDir()
    })
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: DAILY_PROJECT_ID,
      notebookPath: `${DAY}.md`,
      title: `daily.title:${DAY}`
    })
    expect(session).toMatchObject({ id: 's-daily', workingDirectory: dailyDir() })
    expect(publish.mock.calls).toEqual([[{ type: 'daily.changed' }]])
  })

  it('DS-5 再次打开：复用那条会话；文件已在就不重写、不广播', async () => {
    put(`${DAY}.md`, '我自己写的\n')
    projects.set(DAILY_PROJECT_ID, dailyRow())
    vi.mocked(sessionDao.findByProjectAndNotebookPath).mockReturnValue(
      sessionRow({ id: 'existing', projectId: DAILY_PROJECT_ID })
    )

    expect((await openReport(DAY)).id).toBe('existing')
    expect(sessionDao.findByProjectAndNotebookPath).toHaveBeenCalledWith(
      DAILY_PROJECT_ID,
      `${DAY}.md`
    )
    expect(sessionService.create).not.toHaveBeenCalled()
    expect(projects.size).toBe(1)
    expect(readFileSync(fileOf(DAY), 'utf8')).toBe('我自己写的\n')
    expect(publish).not.toHaveBeenCalled()
  })

  it('DS-6 未来的日子与不是日子的入参：拒绝，什么都不建', async () => {
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    for (const day of [localDayKey(tomorrow), '2025-02-30', '../../etc/passwd', '']) {
      await expect(openReport(day), day).rejects.toThrow()
    }
    expect(existsSync(dailyDir())).toBe(false)
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('DS-7 今天可以写（「未来」从明天算起）', async () => {
    const today = localDayKey(new Date())
    await openReport(today)
    expect(existsSync(fileOf(today))).toBe(true)
  })

  it('DS-8 目录里有用户的 `_template.md`：照它建', async () => {
    put('_template.md', '## 今天\n\n- \n')
    await openReport(DAY)
    expect(readFileSync(fileOf(DAY), 'utf8')).toBe('## 今天\n\n- \n')
  })

  it('DS-9 隐藏项目行的 path 漂移（home 迁移）：经共享 ensureProject 补 path，不重插', async () => {
    projects.set(DAILY_PROJECT_ID, dailyRow({ path: '/old/home/.shuvix/daily' }))
    expect((await ensureDailyProject()).path).toBe(dailyDir())
    expect(projectService.ensureProject).toHaveBeenCalledWith({
      id: DAILY_PROJECT_ID,
      name: 'Daily',
      path: dailyDir()
    })
    expect(projects.size).toBe(1)
    expect(projects.get(DAILY_PROJECT_ID)?.path).toBe(dailyDir())
  })
})

describe('触发运行前建好目录', () => {
  it('DS-10 ensureDailyDir：目录不在就建出来（不建文件、不插项目行、不广播）；已在时原样，里面的日报不动', () => {
    expect(existsSync(dailyDir())).toBe(false)
    ensureDailyDir()
    expect(existsSync(dailyDir())).toBe(true)
    expect(reportDaysInMonth(2025, 3)).toEqual([])
    expect(projectService.ensureProject).not.toHaveBeenCalled()
    expect(projects.size).toBe(0)
    expect(publish).not.toHaveBeenCalled()

    put(`${DAY}.md`, '---\nshuvix: daily v1\n---\n\n- 写过的\n')
    ensureDailyDir()
    expect(readFileSync(fileOf(DAY), 'utf8')).toBe('---\nshuvix: daily v1\n---\n\n- 写过的\n')
  })
})
