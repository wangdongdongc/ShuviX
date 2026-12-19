/**
 * registryNotes —— 四个注册表目录（bot / agent / 安全策略 / hook）的 md「怎么打开」与
 * 「写完告诉谁」。
 *
 * 打开与 knowledgeNotes 同一套做法，测法也照它：每个目录一个隐藏承载项目（固定 id、path =
 * 该目录）按需插入、历史行漂移自愈；一份文件至多一条笔记本会话，重复打开复用；**文件名在碰
 * 任何东西之前先过白名单** —— 它来自渲染进程，而打开的是一条会往盘上写的笔记本会话。
 * 写入回执 bot 目录要（改名迁移 + bot.changed），agents / policies / hooks 目录也要（没有服务
 * 要观察，但侧栏那几组的行标签就在屏幕上、改名发生在同一个窗口里 → agent.changed /
 * policy.changed / hook.changed）；内置目录（随包发布、只读）一律不回执。
 *
 * dao / sessionService / botService 是替身；**fs 是真的** —— 「存在且是普通文件」只有真目录
 * 测得出来（一个叫 `looks-like.md` 的目录就是这么漏过去的，RN-9）。四个目录挂在每个用例各自的
 * 随机临时根下，默认都**不存在**（RN-1：插项目行不该顺手把目录建出来）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  REGISTRY_NOTE_PROJECT_IDS,
  type RegistryNoteKind
} from '@shuvix/chat-protocol/registryNotes'
import type { Project, Session } from '../../types'

/** 临时根 + 五个注册表目录。paths 替身与用例共用这一份，两边拼出的路径逐字相同 */
const tmp = vi.hoisted(() => {
  const state = { base: '' }
  const subdir = {
    bot: 'bots',
    agent: 'agents',
    // 内置档案随包发布（真实路径在应用包里）——这里只要是**另一个目录**，用来钉「它不是 agents 目录」
    agentBuiltin: 'builtin-agents',
    policy: 'policies',
    // 内置策略同内置档案：另一个目录，钉「它不是 policies 目录」（只读，不写、不广播）
    policyBuiltin: 'builtin-policies',
    hook: 'hooks',
    hookBuiltin: 'builtin-hooks',
    // 日报目录不是注册表，但经笔记本落盘同样要回执（daily.changed，日历跟着更新）
    daily: 'daily',
    // 跟踪项目录（实验）同理（tracking.changed）
    tracking: 'tracking'
  }
  return {
    state,
    dirOf: (kind: keyof typeof subdir): string => `${state.base}/${subdir[kind]}`
  }
})

vi.mock('../../utils/paths', () => ({
  getDefaultBotsDir: () => tmp.dirOf('bot'),
  getDefaultAgentsDir: () => tmp.dirOf('agent'),
  getBuiltinAgentsDir: () => tmp.dirOf('agentBuiltin'),
  getDefaultPoliciesDir: () => tmp.dirOf('policy'),
  getBuiltinPoliciesDir: () => tmp.dirOf('policyBuiltin'),
  getDefaultHooksDir: () => tmp.dirOf('hook'),
  getBuiltinHooksDir: () => tmp.dirOf('hookBuiltin'),
  getDefaultDailyDir: () => tmp.dirOf('daily'),
  getDefaultTrackingDir: () => tmp.dirOf('tracking')
}))
const projects = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../projectService', () => ({
  projectService: {
    ensureProject: vi.fn(
      async (params: { id: string; name?: string; path?: string }): Promise<unknown> => {
        const existing = projects.get(params.id) as
          | { id: string; name: string; path: string; updatedAt: number }
          | undefined
        if (existing) {
          const next = {
            ...existing,
            ...(params.name !== undefined && params.name !== existing.name
              ? { name: params.name }
              : {}),
            ...(params.path !== undefined && params.path !== existing.path
              ? { path: params.path }
              : {})
          }
          if (next.name !== existing.name || next.path !== existing.path) {
            next.updatedAt = existing.updatedAt + 1
          }
          projects.set(params.id, next)
          return next
        }
        const now = Date.now()
        const created = {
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
  // findById：registryNoteFileOf 经 sessionRecords.findById 落到这里（非内存会话）
  sessionDao: { findByProjectAndNotebookPath: vi.fn(), findById: vi.fn() }
}))
vi.mock('../sessionService', () => ({
  sessionService: {
    create: vi.fn((p: Record<string, unknown> | undefined) => ({ id: 's-new', ...p }))
  }
}))
vi.mock('../botService', () => ({
  botService: { noteWriting: vi.fn(), noteWritten: vi.fn() }
}))

import { sessionDao } from '../../dao/sessionDao'
import { appEventBus } from '../../utils/appEventBus'
import { sessionService } from '../sessionService'
import { projectService } from '../projectService'
import { botService } from '../botService'
import {
  ensureRegistryNoteProject,
  observeRegistryWrite,
  openRegistryNote,
  registryNoteFileOf
} from '../registryNotes'

const publish = vi.spyOn(appEventBus, 'publish')

const KINDS = [
  'bot',
  'agent',
  'agentBuiltin',
  'policy',
  'policyBuiltin',
  'hook',
  'hookBuiltin'
] as const
const { dirOf } = tmp

/** 各注册表隐藏项目的名字（项目列表里看不见，只在日志与调试里认得出是谁） */
const NAMES: Record<RegistryNoteKind, string> = {
  bot: 'Bots',
  agent: 'Agents',
  agentBuiltin: 'Builtin Agents',
  policy: 'Policies',
  policyBuiltin: 'Builtin Policies',
  hook: 'Hooks',
  hookBuiltin: 'Builtin Hooks'
}

/** 一行与当前目录一致的隐藏项目（over 用来制造漂移） */
const registryRow = (kind: RegistryNoteKind, over: Partial<Project> = {}): Project => ({
  id: REGISTRY_NOTE_PROJECT_IDS[kind],
  name: NAMES[kind],
  path: dirOf(kind),
  systemPrompt: '',
  settings: {},
  archivedAt: 0,
  createdAt: 100,
  updatedAt: 200,
  ...over
})

/** 放一份真文件（父目录按需建） */
const putFile = (path: string, text = '---\nname: x\n---\n\nbody\n'): string => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

/** 某个替身第一次被调用的全局序号（比先后用） */
const firstCall = (fn: { mock: { invocationCallOrder: number[] } }): number =>
  fn.mock.invocationCallOrder[0]

beforeEach(() => {
  vi.clearAllMocks()
  // RN-10 给 noteWritten 装过实现：连实现一起清掉，不让它漏进后面的用例
  vi.mocked(botService.noteWriting).mockReset()
  vi.mocked(botService.noteWritten).mockReset()
  tmp.state.base = join(
    tmpdir(),
    `shuvix-registry-notes-${process.pid}-${Math.random().toString(36).slice(2)}`
  )
  projects.clear()
  vi.mocked(sessionDao.findByProjectAndNotebookPath).mockReturnValue(undefined)
  vi.mocked(sessionDao.findById).mockReturnValue(undefined)
})

afterEach(() => {
  rmSync(tmp.state.base, { recursive: true, force: true })
})

describe('ensureRegistryNoteProject', () => {
  it.each(KINDS)(
    'RN-1 首次（%s）：ensureProject 建一行隐藏项目（固定 id / 名 / path = 该注册表目录），不广播、不建目录',
    async (kind) => {
      const before = Date.now()
      const project = await ensureRegistryNoteProject(kind)
      const after = Date.now()

      expect(projectService.ensureProject).toHaveBeenCalledTimes(1)
      expect(projectService.ensureProject).toHaveBeenCalledWith({
        id: REGISTRY_NOTE_PROJECT_IDS[kind],
        name: NAMES[kind],
        path: dirOf(kind)
      })
      expect(project).toEqual({
        id: REGISTRY_NOTE_PROJECT_IDS[kind],
        name: NAMES[kind],
        path: dirOf(kind),
        systemPrompt: '',
        settings: {},
        archivedAt: 0,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number)
      })
      expect(project.createdAt).toBeGreaterThanOrEqual(before)
      expect(project.createdAt).toBeLessThanOrEqual(after)
      expect(project.updatedAt).toBe(project.createdAt)
      // 项目列表里看不见它：发 project.changed 只会让所有窗口白重拉一遍列表
      expect(publish).not.toHaveBeenCalled()
      // 目录归新建文件时懒建 —— 首次打开设置页不该往 ~/.shuvix 里撒四个空目录
      expect(existsSync(dirOf(kind))).toBe(false)
    }
  )

  it('RN-2 已有且一致的行原样返回；不重复插入', async () => {
    const row = registryRow('bot')
    projects.set(row.id, row)

    const out = await ensureRegistryNoteProject('bot')
    expect(out).toEqual(row)
    expect(projects.size).toBe(1)
  })

  it('RN-3 自愈：path 漂移只补 path、name 漂移只补 name、都漂移一次补两键；其余字段保留；不重插', async () => {
    const id = REGISTRY_NOTE_PROJECT_IDS.policy
    const root = dirOf('policy')

    const moved = registryRow('policy', { path: '/old/home/.shuvix/policies' })
    projects.set(id, { ...moved })
    let out = await ensureRegistryNoteProject('policy')
    expect(out).toMatchObject({ id, path: root, name: 'Policies' })
    expect(projects.size).toBe(1)

    const renamed = registryRow('policy', { name: 'Security Policies' })
    projects.set(id, { ...renamed })
    out = await ensureRegistryNoteProject('policy')
    expect(out).toMatchObject({ id, name: 'Policies' })
    expect(projects.size).toBe(1)

    const both = registryRow('policy', {
      name: 'Security Policies',
      path: '/old/home/.shuvix/policies',
      settings: { enabledTools: ['mcp:keep'] }
    })
    projects.set(id, { ...both })
    out = await ensureRegistryNoteProject('policy')
    expect(out).toMatchObject({
      id,
      path: root,
      name: 'Policies',
      settings: { enabledTools: ['mcp:keep'] }
    })
    expect(projects.size).toBe(1)
  })

  it('RN-4 kind 不串：agent 只 ensure agent 的项目 id，插入行的 path 是 agents 目录', async () => {
    const project = await ensureRegistryNoteProject('agent')

    expect(projectService.ensureProject).toHaveBeenCalledWith({
      id: REGISTRY_NOTE_PROJECT_IDS.agent,
      name: 'Agents',
      path: dirOf('agent')
    })
    expect(project.path).toBe(dirOf('agent'))
  })

  it('RN-4b 内置档案是**另一个**载体：agentBuiltin 只 ensure `__agents_builtin__`，插入行的 path 是随包目录', async () => {
    const project = await ensureRegistryNoteProject('agentBuiltin')

    expect(projectService.ensureProject).toHaveBeenCalledWith({
      id: REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
      name: 'Builtin Agents',
      path: dirOf('agentBuiltin')
    })
    expect(REGISTRY_NOTE_PROJECT_IDS.agentBuiltin).not.toBe(REGISTRY_NOTE_PROJECT_IDS.agent)
    expect(project.path).toBe(dirOf('agentBuiltin'))
    expect(project.path).not.toBe(dirOf('agent'))
  })
})

describe('openRegistryNote', () => {
  it('RN-5 无既有会话：先 ensureProject、再 create（projectId / 文件名原样 / 去掉 .md 为标题）；回会话 + 工作目录 = bots 目录', async () => {
    putFile(join(dirOf('bot'), 'scout.md'))

    const session = await openRegistryNote('bot', 'scout.md')

    expect(sessionService.create).toHaveBeenCalledTimes(1)
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
      notebookPath: 'scout.md',
      title: 'scout'
    })
    // 会话挂在一行还不存在的项目上，会让它的工作目录解析不出来
    expect(projectService.ensureProject).toHaveBeenCalledTimes(1)
    expect(firstCall(vi.mocked(projectService.ensureProject))).toBeLessThan(
      firstCall(vi.mocked(sessionService.create))
    )
    // 工作目录回带给设置页：它据此认出「这条笔记的文件变了」
    expect(session).toEqual({
      id: 's-new',
      projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
      notebookPath: 'scout.md',
      title: 'scout',
      workingDirectory: dirOf('bot')
    })
  })

  it('RN-6 标题：给了则裁首尾空白；全空白回落文件名去后缀；大写后缀 LOUD.MD 照收，notebookPath 逐字不改', async () => {
    const projectId = REGISTRY_NOTE_PROJECT_IDS.bot
    putFile(join(dirOf('bot'), 'scout.md'))
    putFile(join(dirOf('bot'), 'LOUD.MD'))

    await openRegistryNote('bot', 'scout.md', ' Scout ')
    expect(sessionService.create).toHaveBeenLastCalledWith({
      projectId,
      notebookPath: 'scout.md',
      title: 'Scout'
    })

    await openRegistryNote('bot', 'scout.md', '   ')
    expect(sessionService.create).toHaveBeenLastCalledWith({
      projectId,
      notebookPath: 'scout.md',
      title: 'scout'
    })

    // 扫描对后缀大小写不敏感（列得出来的就该打得开）；notebookPath 是查重键，不做任何归一
    await openRegistryNote('bot', 'LOUD.MD')
    expect(sessionService.create).toHaveBeenLastCalledWith({
      projectId,
      notebookPath: 'LOUD.MD',
      title: 'LOUD'
    })
  })

  it('RN-7 复用：同文件已有会话 → 按 (项目 id, 文件名) 精确查到并原样回（+ 工作目录）；不 create，换个标题也不改什么', async () => {
    // 身份是文件名而不是 frontmatter name：改名、写坏、修好，打开的始终是同一条会话
    putFile(join(dirOf('bot'), 'scout.md'))
    const existing = {
      id: 's-old',
      title: 'scout',
      projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
      parentId: null,
      settings: { notebookPath: 'scout.md' },
      createdAt: 1,
      updatedAt: 1
    } as Session
    vi.mocked(sessionDao.findByProjectAndNotebookPath).mockImplementation((projectId, path) =>
      projectId === REGISTRY_NOTE_PROJECT_IDS.bot && path === 'scout.md' ? existing : undefined
    )

    const expected = { ...existing, workingDirectory: dirOf('bot') }
    expect(await openRegistryNote('bot', 'scout.md')).toEqual(expected)
    expect(await openRegistryNote('bot', 'scout.md', 'A Different Title')).toEqual(expected)

    expect(sessionService.create).not.toHaveBeenCalled()
    expect(vi.mocked(sessionDao.findByProjectAndNotebookPath).mock.calls).toEqual([
      [REGISTRY_NOTE_PROJECT_IDS.bot, 'scout.md'],
      [REGISTRY_NOTE_PROJECT_IDS.bot, 'scout.md']
    ])
  })

  it.each(KINDS)(
    'RN-8 文件名白名单（%s）：越界 / 子路径 / 绝对路径 / 点文件 / 非 .md / 无后缀 / 空 / 尾随分隔符 / 不存在 / 只在别的注册表目录里有 —— 一律抛错，且没 ensure 项目、没查会话、没建会话',
    async (kind) => {
      const dir = dirOf(kind)
      // 能放真文件的都放上：拒绝得是白名单拒的，而不是恰好不存在
      putFile(join(tmp.state.base, 'outside.md'))
      putFile(join(dir, '.hidden.md'))
      putFile(join(dir, 'x.txt'))
      putFile(join(dir, 'x'))
      putFile(join(dir, 'sub', 'x.md'))
      // scout.md 只在另外三个注册表目录里有：存在性按这个 kind 的目录判，不是「哪个目录里有都行」
      for (const other of KINDS) if (other !== kind) putFile(join(dirOf(other), 'scout.md'))

      const bad = [
        '../x.md',
        '..\\x.md',
        'sub/x.md',
        'sub\\x.md',
        '/abs/x.md',
        '.hidden.md',
        'x.txt',
        'x',
        '',
        'x.md/',
        'nope.md',
        '../outside.md',
        'scout.md'
      ]
      for (const fileName of bad) {
        await expect(openRegistryNote(kind, fileName), JSON.stringify(fileName)).rejects.toThrow(
          new RegExp(`Invalid ${kind} file`)
        )
      }
      // 守门在最前面：被拒的文件名连一行隐藏项目都不该留下
      expect(projectService.ensureProject).not.toHaveBeenCalled()
      expect(sessionDao.findByProjectAndNotebookPath).not.toHaveBeenCalled()
      expect(sessionService.create).not.toHaveBeenCalled()

      // 正控制组：同一个目录里真实存在的 .md 打得开 —— 上面的拒绝不是因为目录取错了
      putFile(join(dir, 'ok.md'))
      expect((await openRegistryNote(kind, 'ok.md')).workingDirectory).toBe(dir)
    }
  )

  it('RN-9 目录不是文件：注册表目录里一个叫 looks-like.md 的目录 → 抛错（笔记本读不了它）', async () => {
    // 只查「存在」会放行它：建出一条打开就报错、却永远复用的笔记本会话
    mkdirSync(join(dirOf('bot'), 'looks-like.md'), { recursive: true })

    await expect(openRegistryNote('bot', 'looks-like.md')).rejects.toThrow(/Invalid bot file/)
    expect(projectService.ensureProject).not.toHaveBeenCalled()
    expect(sessionDao.findByProjectAndNotebookPath).not.toHaveBeenCalled()
    expect(sessionService.create).not.toHaveBeenCalled()
  })
})

describe('observeRegistryWrite', () => {
  it('RN-10 bots 目录下的 .md：写之前 noteWriting(bots 目录 + 文件名)、写完（promise 落定之后）noteWritten()；写函数的结果按引用原样返回', async () => {
    // noteWriting 要赶在落盘之前记下改名前的名字（重启后第一笔写的基线），noteWritten 要等
    // 落盘之后才重扫 —— 顺序反了，迁移就拿不到「旧名」或看不到「新名」
    const path = join(dirOf('bot'), 'scout.md')
    const value = { ok: true as const }
    let settled = false
    let settledAtNoteWritten: boolean | undefined
    vi.mocked(botService.noteWritten).mockImplementation(() => {
      settledAtNoteWritten = settled
    })
    const write = vi.fn(async () => {
      // 让出一拍：noteWritten 若只等「调用了 write」而不等它落定，这里的旗子还没立起来
      await new Promise((resolve) => setTimeout(resolve, 0))
      settled = true
      return value
    })

    const out = await observeRegistryWrite(path, write)

    expect(out).toBe(value)
    expect(write).toHaveBeenCalledTimes(1)
    expect(vi.mocked(botService.noteWriting).mock.calls).toEqual([[path]])
    expect(vi.mocked(botService.noteWritten).mock.calls).toEqual([[]])
    expect(settledAtNoteWritten).toBe(true)
    expect(firstCall(vi.mocked(botService.noteWriting))).toBeLessThan(firstCall(write))
    expect(firstCall(write)).toBeLessThan(firstCall(vi.mocked(botService.noteWritten)))
  })

  it('RN-11 [钉现状] 写失败也回执：resolve {ok:false} → noteWritten 一次、值原样回；reject → noteWritten 一次、拒绝原样抛出', async () => {
    // noteWritten 在 finally 里：失败的一笔照样重扫、照样（防抖后）广播 bot.changed。
    // 多一次白扫，换来「半途失败但其实已落盘」的那一笔不会漏掉改名迁移
    const path = join(dirOf('bot'), 'scout.md')

    const failed = { ok: false as const, error: 'EACCES: permission denied' }
    await expect(observeRegistryWrite(path, async () => failed)).resolves.toBe(failed)
    expect(botService.noteWriting).toHaveBeenCalledTimes(1)
    expect(botService.noteWritten).toHaveBeenCalledTimes(1)

    vi.mocked(botService.noteWriting).mockClear()
    vi.mocked(botService.noteWritten).mockClear()
    const boom = new Error('ENOSPC: no space left on device')
    await expect(
      observeRegistryWrite(path, async () => {
        throw boom
      })
    ).rejects.toBe(boom)
    expect(botService.noteWriting).toHaveBeenCalledTimes(1)
    expect(botService.noteWritten).toHaveBeenCalledTimes(1)
  })

  it('RN-12 bots / agents / policies / hooks 目录之外一律不回执：非 .md、bots 的子目录、内置策略与内置 hook 目录、名字以 bots 开头的兄弟目录、相对路径 —— 写照常只调一次、值照常透传、不广播', async () => {
    // 内置策略 / 内置 hook 目录只读（同 RN-15 的内置档案目录）：真有一笔写到这里，也不该当成
    // 「用户改了自己的策略 / hook」去让侧栏重扫；`bots-evil` 是给前缀匹配（startsWith(botsDir)）准备的陷阱
    const bots = dirOf('bot')
    const targets = [
      join(bots, 'notes.txt'),
      join(bots, 'sub', 'x.md'),
      join(dirOf('policyBuiltin'), 'x.md'),
      join(dirOf('hookBuiltin'), 'x.md'),
      join(tmp.state.base, 'bots-evil', 'x.md'),
      'scout.md'
    ]
    for (const target of targets) {
      const value = { ok: true as const, target }
      const write = vi.fn(async () => value)
      await expect(observeRegistryWrite(target, write), target).resolves.toBe(value)
      expect(write, target).toHaveBeenCalledTimes(1)
    }
    expect(botService.noteWriting).not.toHaveBeenCalled()
    expect(botService.noteWritten).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('RN-14 agents 目录下的 .md：写完（promise 落定之后）合并窗口内广播一次 agent.changed；不惊动 botService，值照常透传', async () => {
    // 没有服务要观察 agents 目录（每次用到都现扫），要的只是让侧栏那一组重扫 —— 而改名就发生在
    // 同一个窗口的笔记本里，没有「切窗口」这一下可以兜底。合并窗口存在的理由同 bot：笔记本每
    // 200ms 防抖落一次盘，连续打字不该让分组一直重扫
    vi.useFakeTimers()
    try {
      const path = join(dirOf('agent'), 'x.md')
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      await expect(observeRegistryWrite(path, write)).resolves.toBe(value)
      expect(write).toHaveBeenCalledTimes(1)
      expect(botService.noteWriting).not.toHaveBeenCalled()
      expect(botService.noteWritten).not.toHaveBeenCalled()
      // 合并窗口未到：一笔都还没广播
      expect(publish).not.toHaveBeenCalled()

      await expect(observeRegistryWrite(path, write)).resolves.toBe(value)
      vi.advanceTimersByTime(300)
      expect(publish.mock.calls).toEqual([[{ type: 'agent.changed' }]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('RN-16 policies 目录下的 .md：写完（promise 落定之后）合并窗口内广播一次 policy.changed；不惊动 botService，值照常透传', async () => {
    // 与 RN-14 同一个理由：侧栏「安全策略」分组的行标签就在屏幕上，而改名 / 写坏 / 修好都发生在
    // 同一个窗口的笔记本里。两个目录的合并窗口互相独立（各计各的），连写两份不同注册表的文件
    // 不该互相吞掉对方的广播
    vi.useFakeTimers()
    try {
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      await expect(observeRegistryWrite(join(dirOf('policy'), 'x.md'), write)).resolves.toBe(value)
      await expect(observeRegistryWrite(join(dirOf('policy'), 'y.md'), write)).resolves.toBe(value)
      // 合并窗口未到：一笔都还没广播
      expect(publish).not.toHaveBeenCalled()

      vi.advanceTimersByTime(300)
      expect(publish.mock.calls).toEqual([[{ type: 'policy.changed' }]])
      expect(botService.noteWriting).not.toHaveBeenCalled()
      expect(botService.noteWritten).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('RN-17 hooks 目录下的 .md：写完（promise 落定之后）合并窗口内广播一次 hook.changed；不惊动 botService，值照常透传', async () => {
    // 与 RN-16 同一个理由：侧栏「Hooks」分组的行标签就在屏幕上，而改名 / 写坏 / 修好都发生在
    // 同一个窗口的笔记本里。runner 不依赖这个事件（每次 fire 现算注册表），它只是给 UI 重扫
    vi.useFakeTimers()
    try {
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      await expect(observeRegistryWrite(join(dirOf('hook'), 'x.md'), write)).resolves.toBe(value)
      await expect(observeRegistryWrite(join(dirOf('hook'), 'y.md'), write)).resolves.toBe(value)
      // 合并窗口未到：一笔都还没广播
      expect(publish).not.toHaveBeenCalled()

      vi.advanceTimersByTime(300)
      expect(publish.mock.calls).toEqual([[{ type: 'hook.changed' }]])
      expect(botService.noteWriting).not.toHaveBeenCalled()
      expect(botService.noteWritten).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('RN-18 日报目录下的 .md：写完（promise 落定之后）合并窗口内广播一次 daily.changed；不惊动 botService，值照常透传', async () => {
    // 日历上的点与当天摘录跟着笔记本里打的字走；笔记本每 200ms 防抖落一次盘，合并成一次广播
    vi.useFakeTimers()
    try {
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      await expect(
        observeRegistryWrite(join(tmp.dirOf('daily'), '2026-10-22.md'), write)
      ).resolves.toBe(value)
      await expect(
        observeRegistryWrite(join(tmp.dirOf('daily'), '2026-10-22.md'), write)
      ).resolves.toBe(value)
      expect(publish).not.toHaveBeenCalled()

      vi.advanceTimersByTime(300)
      expect(publish.mock.calls).toEqual([[{ type: 'daily.changed' }]])
      expect(botService.noteWriting).not.toHaveBeenCalled()
      expect(botService.noteWritten).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('RN-19 跟踪项目录下的 .md：值照常透传；连写三笔 → 合并窗口过后只广播一次 tracking.changed；不惊动 botService；写失败也广播（finally）', async () => {
    // 侧栏「跟踪项」分组的标题跟着笔记本里改的一级标题走（实验）；与日报同一套合并窗口
    vi.useFakeTimers()
    try {
      const path = join(tmp.dirOf('tracking'), 'a.md')
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      for (let i = 0; i < 3; i++) {
        await expect(observeRegistryWrite(path, write)).resolves.toBe(value)
      }
      expect(write).toHaveBeenCalledTimes(3)
      // 合并窗口未到：一笔都还没广播
      expect(publish).not.toHaveBeenCalled()
      vi.advanceTimersByTime(299)
      expect(publish).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(publish.mock.calls).toEqual([[{ type: 'tracking.changed' }]])
      expect(botService.noteWriting).not.toHaveBeenCalled()
      expect(botService.noteWritten).not.toHaveBeenCalled()

      // 写失败（reject）：拒绝原样抛出，窗口过后照样广播一次
      publish.mockClear()
      const boom = new Error('disk full')
      await expect(
        observeRegistryWrite(path, async () => {
          throw boom
        })
      ).rejects.toBe(boom)
      vi.advanceTimersByTime(300)
      expect(publish.mock.calls).toEqual([[{ type: 'tracking.changed' }]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('RN-19b [钉现状] 跟踪项目录的子目录里的 .md：不广播 tracking.changed（侧栏只列顶层文件），值照常透传', async () => {
    vi.useFakeTimers()
    try {
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      await expect(
        observeRegistryWrite(join(tmp.dirOf('tracking'), 'sub', 'a.md'), write)
      ).resolves.toBe(value)
      expect(write).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1000)
      expect(publish).not.toHaveBeenCalled()
      expect(botService.noteWriting).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('RN-13 路径先规范化再判：`sub/..` 绕回 bots 目录、重复分隔符都照样回执；noteWriting 收到的是 bots 目录 + 文件名（后缀大小写原样）', async () => {
    // noteWriting 的路径是 botService 改名记录的键：它必须与扫描拼出来的 join(botsDir, 文件名)
    // 逐字相同，否则每一笔写都被当成「没见过的文件」
    const bots = dirOf('bot')
    const write = vi.fn(async () => ({ ok: true as const }))

    await observeRegistryWrite(`${bots}/sub/../Scout.MD`, write)
    expect(vi.mocked(botService.noteWriting).mock.calls).toEqual([[join(bots, 'Scout.MD')]])
    expect(botService.noteWritten).toHaveBeenCalledTimes(1)

    await observeRegistryWrite(`${bots}//x.md`, write)
    expect(vi.mocked(botService.noteWriting).mock.calls[1]).toEqual([join(bots, 'x.md')])
    expect(botService.noteWritten).toHaveBeenCalledTimes(2)
    expect(write).toHaveBeenCalledTimes(2)
  })

  it('RN-15 **内置**档案目录下的 .md：不广播 agent.changed、不惊动 botService，值照常透传', async () => {
    // 回执认的是 agents 目录，内置那份住在应用包里、只读，本就没有写路径 —— 真有一笔写到
    // 这里，它也不该被当成「用户改了自己的档案」去让侧栏重扫（更别说那是在改产品文件）。
    // 前缀匹配（startsWith）写法会把 `…/builtin-agents` 之外的兄弟目录一并认进来，这条同时挡它
    vi.useFakeTimers()
    try {
      const value = { ok: true as const }
      const write = vi.fn(async () => value)

      await expect(
        observeRegistryWrite(join(dirOf('agentBuiltin'), 'work.zh.md'), write)
      ).resolves.toBe(value)
      expect(write).toHaveBeenCalledTimes(1)
      expect(botService.noteWriting).not.toHaveBeenCalled()
      expect(botService.noteWritten).not.toHaveBeenCalled()
      // 合并窗口整个走完也一声不吭（RN-14 里同样的等待会等出一次广播）
      vi.advanceTimersByTime(1000)
      expect(publish).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * registryNoteFileOf —— md 扩展元数据（mdMetaService）按**笔记本会话**认文件：会话挂在七个注册表载体项目之一、
 * notebookPath 是单个 `.md` 文件名 → 回这份文件（类型归回本类、绝对路径 = 载体目录 + 文件名、内置标记）；
 * 其余一律 null。路径只由「载体目录 + 文件名」拼出 —— notebookPath 按不可信数据再验一遍。
 */
describe('registryNoteFileOf', () => {
  /** 一条会话行（只填被读到的字段） */
  const sessionRow = (projectId: string | null, notebookPath: unknown): Session =>
    ({
      id: 's-note',
      projectId,
      settings: notebookPath === undefined ? {} : { notebookPath }
    }) as unknown as Session
  const BASE_KIND: Record<RegistryNoteKind, 'agent' | 'bot' | 'hook' | 'policy'> = {
    bot: 'bot',
    agent: 'agent',
    agentBuiltin: 'agent',
    policy: 'policy',
    policyBuiltin: 'policy',
    hook: 'hook',
    hookBuiltin: 'hook'
  }

  it.each(KINDS)(
    'RN-F1 载体 %s：类型归回本类、绝对路径 = 该目录 + 文件名、只有 *Builtin 是内置',
    (kind) => {
      vi.mocked(sessionDao.findById).mockReturnValue(
        sessionRow(REGISTRY_NOTE_PROJECT_IDS[kind], 'x.md')
      )
      expect(registryNoteFileOf('s-note')).toEqual({
        kind: BASE_KIND[kind],
        absPath: join(dirOf(kind), 'x.md'),
        builtin: kind.endsWith('Builtin'),
        fileName: 'x.md'
      })
      expect(sessionDao.findById).toHaveBeenCalledWith('s-note')
    }
  )

  it('RN-F2 不是注册表笔记 → null：查无此会话 / 没有项目 / 普通项目 p1 / 知识库载体', () => {
    expect(registryNoteFileOf('missing')).toBeNull()
    for (const projectId of [null, 'p1', '__knowledge__']) {
      vi.mocked(sessionDao.findById).mockReturnValue(sessionRow(projectId, 'x.md'))
      expect(registryNoteFileOf('s-note'), String(projectId)).toBeNull()
    }
  })

  it.each([
    ['缺 notebookPath', undefined],
    ['数字', 42],
    ['空串', ''],
    ['子路径 /', 'sub/x.md'],
    ['子路径 \\', 'sub\\x.md'],
    ['点文件', '.hidden.md'],
    ['非 .md', 'x.txt'],
    ['越界 ..', '../x.md']
  ])('RN-F3 notebookPath 不是单个 .md 文件名（%s）→ null', (_label, notebookPath) => {
    vi.mocked(sessionDao.findById).mockReturnValue(
      sessionRow(REGISTRY_NOTE_PROJECT_IDS.agent, notebookPath)
    )
    expect(registryNoteFileOf('s-note')).toBeNull()
  })

  it('RN-F3b 大写后缀 LOUD.MD 照收，文件名逐字不改', () => {
    vi.mocked(sessionDao.findById).mockReturnValue(
      sessionRow(REGISTRY_NOTE_PROJECT_IDS.agent, 'LOUD.MD')
    )
    expect(registryNoteFileOf('s-note')).toMatchObject({
      fileName: 'LOUD.MD',
      absPath: join(dirOf('agent'), 'LOUD.MD')
    })
  })

  it('RN-F4 文件不存在也照样解析（存在与否归读文件的一方）', () => {
    vi.mocked(sessionDao.findById).mockReturnValue(
      sessionRow(REGISTRY_NOTE_PROJECT_IDS.hook, 'gone.md')
    )
    const note = registryNoteFileOf('s-note')
    expect(note?.absPath).toBe(join(dirOf('hook'), 'gone.md'))
    expect(existsSync(note!.absPath)).toBe(false)
  })
})
