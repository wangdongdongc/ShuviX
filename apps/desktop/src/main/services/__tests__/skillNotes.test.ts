/**
 * skillNotes —— 侧栏「技能」分组点一行时的后端：那份 `SKILL.md` 该挂在哪个承载项目下、
 * 按什么键复用会话、以及一个外部目录被移除时要连带清掉什么。
 *
 * 与 registryNotes / knowledgeNotes 同一条路，测法也照它们；技能比它们多的那一层麻烦是
 * **承载项目不是一张写死的表**：默认目录与内置目录各一个固定 id，外部目录数量不定、名字由
 * 用户取，id 只能按目录名现拼（`__skills:<name>__`）。于是这一组盯三件事：
 *
 *   ① 三种来源各进各的承载项目（根决定 notebookPath 相对谁解析，混了就是把存量会话指到别处）；
 *   ② notebookPath 取自 **basePath 的最后一段**而不是 `skill.name` —— 技能的 name 来自 SKILL.md
 *      的 frontmatter，与磁盘目录名并不总是相等（SKN-7）；
 *   ③ 移除外部目录的级联**只删那一个载体**（SKN-9/10）：删多了就是把别的目录的笔记一起抹掉。
 *
 * 共用目录（`~/.claude/skills` / `~/.agents/skills`，组键 `claude` / `agents`）借外部目录那一套
 * 拼法（`__skills:claude__` / `__skills:agents__`），根取自 `skillService.listSharedDirs()`
 * （SKN-14..16）—— 外部目录取不了这两个名字，所以 id 不会撞。
 *
 * dao / sessionService / skillService 是替身；**fs 是真的** —— 「存在且是普通文件」只有真目录
 * 测得出来（一个叫 `SKILL.md` 的目录就是这么漏过去的，SKN-6）。dao 替身背后挂一份内存表而不是
 * 逐条 mockReturnValue：这一组要断的正是「插了行之后再打开会复用」「级联删了哪几条」这类跨调用
 * 的状态，逐条钉返回值只会把用例写成把答案抄两遍。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  isReadOnlySkillProjectId,
  skillDefaultProjectId,
  skillExternalProjectId
} from '@shuvix/chat-protocol/skillNotes'
import type { ExecClient } from '@shuvix/exec-client'
import type { Project, Session, Skill, SkillDir } from '../../types'

/**
 * 临时根 + 三个技能根。paths 替身与用例共用这一份，两边拼出的路径逐字相同。
 * `builtinLang` 可变：内置目录随界面语言换一版（`skills/<lang>/`），SKN-13 靠改它来模拟切语言。
 */
const tmp = vi.hoisted(() => {
  const state = {
    base: '',
    builtinLang: 'en',
    envs: new Map<string, { id: string; kind: string }>(),
    envClients: new Map<string, ExecClient>(),
    envSkills: new Map<string, Skill[]>(),
    envDefaultDir: new Map<string, string>(),
    envExternalDirs: new Map<string, SkillDir[]>(),
    envSharedDirs: new Map<string, SkillDir[]>(),
    driverEnsureClient: vi.fn()
  }
  return {
    state,
    defaultDir: (): string => `${state.base}/skills`,
    builtinDir: (): string => `${state.base}/builtin-skills/${state.builtinLang}`,
    externalDir: (name: string): string => `${state.base}/external/${name}`,
    /** 共用目录（假 home 下）：paths 桩与 listSharedDirs 替身都指这里 */
    sharedDir: (name: 'claude' | 'agents'): string => `${state.base}/home/.${name}/skills`
  }
})

vi.mock('../../utils/paths', () => ({
  getDefaultSkillsDir: () => tmp.defaultDir(),
  getBuiltinSkillsDir: () => tmp.builtinDir(),
  getSharedSkillsDirs: () => ({
    claude: tmp.sharedDir('claude'),
    agents: tmp.sharedDir('agents')
  })
}))
vi.mock('../projectService', () => ({
  projectService: { getById: vi.fn(), ensureProject: vi.fn(), delete: vi.fn() }
}))
vi.mock('../../dao/projectDao', () => ({
  projectDao: { findAll: vi.fn(() => []) }
}))
vi.mock('../../dao/sessionDao', () => ({
  sessionDao: { findByProjectAndNotebookPath: vi.fn(), findByProjectId: vi.fn() }
}))
vi.mock('../sessionService', () => ({
  sessionService: { create: vi.fn(), delete: vi.fn() }
}))
vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: { get: (id: string) => tmp.state.envs.get(id) }
}))
vi.mock('../runtimeEnv/driver', () => ({
  runtimeDriverRegistry: {
    get: () => ({
      getClient: (id: string) => tmp.state.envClients.get(id),
      ensureClient: (env: unknown) => tmp.state.driverEnsureClient(env)
    })
  }
}))
vi.mock('../skillService', () => ({
  skillService: {
    findByName: vi.fn(),
    findByNameAsync: vi.fn(),
    getDefaultSkillsDirAsync: vi.fn(),
    listExternalDirs: vi.fn(),
    listSharedDirs: vi.fn(() => [])
  }
}))

import { projectDao } from '../../dao/projectDao'
import { sessionDao } from '../../dao/sessionDao'
import { sessionService } from '../sessionService'
import { skillService } from '../skillService'
import { projectService } from '../projectService'
import {
  dropEnvSkillCarriers,
  dropExternalSkillCarrier,
  openSkillNote,
  syncSkillBuiltinProject
} from '../skillNotes'

/** 内存表（单线程 + 同步 SQLite 的等价物）—— dao 替身背后就是它 */
interface NoteRow {
  id: string
  projectId: string
  notebookPath: string
  title: string
}
const db = {
  projects: new Map<string, Project>(),
  sessions: [] as NoteRow[],
  seq: 0
}

/** 注册表替身：按名字查得到的技能 + 当前配置里的外部目录 + 在列的共用目录 */
const registry = { skills: [] as Skill[], dirs: [] as SkillDir[], shared: [] as SkillDir[] }

/** 放一份 SKILL.md 并把对应的技能登记进注册表替身，返回它 */
const putSkill = (
  root: string,
  dirEntry: string,
  over: Partial<Skill> & Pick<Skill, 'source'>
): Skill => {
  const base = join(root, dirEntry)
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'SKILL.md'), `---\nname: ${over.name ?? dirEntry}\n---\n\nBODY.\n`)
  const skill: Skill = {
    name: dirEntry,
    description: '',
    content: 'BODY.',
    basePath: base,
    isEnabled: true,
    ...over
  }
  registry.skills.push(skill)
  return skill
}

/** 登记一个外部目录（配置里的那张表） */
const addExternalDir = (name: string): SkillDir => {
  const dir: SkillDir = { name, path: tmp.externalDir(name) }
  mkdirSync(dir.path, { recursive: true })
  registry.dirs.push(dir)
  return dir
}

/** 登记一个在列的共用目录（skillService.listSharedDirs 的那张表） */
const addSharedDir = (name: 'claude' | 'agents'): SkillDir => {
  const dir: SkillDir = { name, path: tmp.sharedDir(name) }
  mkdirSync(dir.path, { recursive: true })
  registry.shared.push(dir)
  return dir
}

/** 直接往内存表里塞一条已有的笔记会话（级联用例的夹具） */
const putNote = (projectId: string, notebookPath: string): NoteRow => {
  const row = { id: `s-seed-${++db.seq}`, projectId, notebookPath, title: notebookPath }
  db.sessions.push(row)
  return row
}

/** 直接往内存表里塞一行承载项目 */
const putCarrier = (id: string, over: Partial<Project> = {}): Project => {
  const project: Project = {
    id,
    name: 'Skills',
    path: tmp.defaultDir(),
    systemPrompt: '',
    settings: {},
    archivedAt: 0,
    createdAt: 100,
    updatedAt: 200,
    ...over
  }
  db.projects.set(id, project)
  return project
}

/** 一个目录树的递归快照（「没顺手建目录 / 没写任何文件」的判据） */
const treeOf = (dir: string): string[] => {
  const out: string[] = []
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      out.push(entry.isDirectory() ? `${rel}/` : rel)
      if (entry.isDirectory()) walk(join(current, entry.name), rel)
    }
  }
  walk(dir, '')
  return out
}

beforeEach(() => {
  vi.clearAllMocks()
  db.projects.clear()
  db.sessions = []
  db.seq = 0
  registry.skills = []
  registry.dirs = []
  registry.shared = []
  tmp.state.builtinLang = 'en'
  tmp.state.envs.clear()
  tmp.state.envClients.clear()
  tmp.state.envSkills.clear()
  tmp.state.envDefaultDir.clear()
  tmp.state.envExternalDirs.clear()
  tmp.state.envSharedDirs.clear()
  tmp.state.driverEnsureClient.mockClear()
  tmp.state.base = join(
    tmpdir(),
    `shuvix-skill-notes-${process.pid}-${Math.random().toString(36).slice(2)}`
  )
  mkdirSync(tmp.state.base, { recursive: true })

  vi.mocked(projectDao.findAll).mockImplementation(() => [...db.projects.values()])
  vi.mocked(projectService.getById).mockImplementation((id: string) => db.projects.get(id))
  vi.mocked(projectService.ensureProject).mockImplementation(
    async (params: { id: string; name?: string; path?: string }): Promise<Project> => {
      const existing = db.projects.get(params.id)
      if (existing) {
        const patch: Partial<Project> = {}
        if (params.name !== undefined && params.name !== existing.name) patch.name = params.name
        if (params.path !== undefined && params.path !== existing.path) patch.path = params.path
        if (Object.keys(patch).length === 0) return existing
        const next = { ...existing, ...patch, updatedAt: existing.updatedAt + 1 }
        db.projects.set(params.id, next)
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
      db.projects.set(params.id, created)
      return created
    }
  )
  vi.mocked(projectService.delete).mockImplementation(async (id: string) => {
    const members = db.sessions.filter((s) => s.projectId === id)
    for (const member of members) await sessionService.delete(member.id)
    db.projects.delete(id)
  })
  vi.mocked(sessionDao.findByProjectAndNotebookPath).mockImplementation(
    (projectId: string, notebookPath: string) =>
      db.sessions.find((s) => s.projectId === projectId && s.notebookPath === notebookPath) as
        | Session
        | undefined
  )
  vi.mocked(sessionDao.findByProjectId).mockImplementation(
    (projectId: string) =>
      db.sessions.filter((s) => s.projectId === projectId) as unknown as Session[]
  )
  vi.mocked(sessionService.create).mockImplementation((params) => {
    const row = {
      id: `s-${++db.seq}`,
      projectId: params?.projectId ?? '',
      notebookPath: params?.notebookPath ?? '',
      title: params?.title ?? ''
    }
    db.sessions.push(row)
    return row as unknown as Session
  })
  vi.mocked(sessionService.delete).mockImplementation(async (id: string) => {
    db.sessions = db.sessions.filter((s) => s.id !== id)
  })
  vi.mocked(skillService.findByName).mockImplementation(
    (name: string) => registry.skills.find((s) => s.name === name) ?? null
  )
  vi.mocked(skillService.findByNameAsync).mockImplementation(
    async (name: string, _projectPath?: string, _client?: unknown, envId?: string) => {
      if (envId && envId !== 'host') {
        const envList = tmp.state.envSkills.get(envId) ?? []
        const inEnv = envList.find((s) => s.name === name)
        if (inEnv) return inEnv
        // 内置技能跨环境共享
        return registry.skills.find((s) => s.source === 'builtin' && s.name === name) ?? null
      }
      return skillService.findByName(name)
    }
  )
  vi.mocked(skillService.getDefaultSkillsDirAsync).mockImplementation(async (envId?: string) => {
    if (envId && envId !== 'host') {
      return tmp.state.envDefaultDir.get(envId) ?? '/home/guest/.shuvix/skills'
    }
    return tmp.defaultDir()
  })
  vi.mocked(skillService.listExternalDirs).mockImplementation((envId?: string) =>
    envId && envId !== 'host' ? (tmp.state.envExternalDirs.get(envId) ?? []) : registry.dirs
  )
  vi.mocked(skillService.listSharedDirs).mockImplementation((envId?: string) =>
    envId && envId !== 'host' ? (tmp.state.envSharedDirs.get(envId) ?? []) : registry.shared
  )
})

afterEach(() => {
  rmSync(tmp.state.base, { recursive: true, force: true })
})

describe('openSkillNote —— 三种来源、三种承载项目', () => {
  it('SKN-1 默认 / 内置 / 外部各进各的承载项目：固定 id 对固定根，三个根两两不等', async () => {
    // 承载项目的 path 决定 notebookPath 相对哪个根解析 —— 三种来源共用一行，就是把存量
    // 会话的落点在几个根之间来回改写
    putSkill(tmp.defaultDir(), 'mine', { source: 'default' })
    putSkill(tmp.builtinDir(), 'drawing', { name: 'builtin:drawing', source: 'builtin' })
    const ext = addExternalDir('ext')
    putSkill(ext.path, 'tool', { name: 'ext:tool', source: 'external', dirName: 'ext' })

    const cases = [
      { name: 'mine', id: SKILL_DEFAULT_PROJECT_ID, root: tmp.defaultDir(), carrier: 'Skills' },
      {
        name: 'builtin:drawing',
        id: SKILL_BUILTIN_PROJECT_ID,
        root: tmp.builtinDir(),
        carrier: 'Builtin Skills'
      },
      {
        name: 'ext:tool',
        id: skillExternalProjectId('ext'),
        root: ext.path,
        carrier: 'Skills: ext'
      }
    ]
    for (const c of cases) {
      const session = await openSkillNote(c.name)
      expect(session.projectId, c.name).toBe(c.id)
      expect(session.workingDirectory, c.name).toBe(c.root)
      expect(db.projects.get(c.id)).toMatchObject({ id: c.id, name: c.carrier, path: c.root })
    }
    // notebookPath 带一层子路径（技能是目录不是单文件），三条各是自己的目录名
    expect(db.sessions.map((s) => `${s.projectId}|${s.notebookPath}`)).toEqual([
      `${SKILL_DEFAULT_PROJECT_ID}|mine/SKILL.md`,
      `${SKILL_BUILTIN_PROJECT_ID}|drawing/SKILL.md`,
      `${skillExternalProjectId('ext')}|tool/SKILL.md`
    ])
    expect(new Set(cases.map((c) => c.root)).size).toBe(3)
    expect(new Set(cases.map((c) => c.id)).size).toBe(3)
  })

  it('SKN-2 幂等：第二次打开复用同一条会话，create 仍只调一次；返回值带工作目录 = 承载项目的 path', async () => {
    // 一份文件至多一条笔记本会话 —— 每点一次开一条，自动保存就有好几条会话在往同一个文件写
    putSkill(tmp.defaultDir(), 'mine', { source: 'default' })

    const first = await openSkillNote('mine')
    const second = await openSkillNote('mine', ' Custom Title ')

    expect(sessionService.create).toHaveBeenCalledTimes(1)
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: SKILL_DEFAULT_PROJECT_ID,
      notebookPath: 'mine/SKILL.md',
      // 标题缺省回落**磁盘目录名**（同 notebookPath 那一段），不是 frontmatter 的 name
      title: 'mine'
    })
    expect(second.id).toBe(first.id)
    expect(second.workingDirectory).toBe(tmp.defaultDir())
    // 承载项目只插一行
    expect(db.projects.size).toBe(1)
    expect(vi.mocked(sessionDao.findByProjectAndNotebookPath).mock.calls).toEqual([
      [SKILL_DEFAULT_PROJECT_ID, 'mine/SKILL.md'],
      [SKILL_DEFAULT_PROJECT_ID, 'mine/SKILL.md']
    ])
  })

  it('SKN-3 建载体项目不动磁盘：打开前后目录树逐条相同，也不给不存在的内置语言目录建一个', async () => {
    // 承载项目是数据库里的一行，与磁盘无关。ensureCarrier 里但凡补一句 mkdirSync，
    // 切一次语言就会在应用包旁边撒出一个空目录（而内置那份根本不该由我们创建）
    putSkill(tmp.defaultDir(), 'mine', { source: 'default' })
    const before = treeOf(tmp.state.base)

    await openSkillNote('mine')
    expect(db.projects.size).toBe(1)
    expect(treeOf(tmp.state.base)).toEqual(before)

    // 内置载体改指到一个盘上没有的语言目录：只改库里那一行，不把目录建出来
    putCarrier(SKILL_BUILTIN_PROJECT_ID, { name: 'Builtin Skills', path: tmp.builtinDir() })
    tmp.state.builtinLang = 'zh'
    await syncSkillBuiltinProject()
    expect(db.projects.get(SKILL_BUILTIN_PROJECT_ID)?.path).toBe(tmp.builtinDir())
    expect(treeOf(tmp.state.base)).toEqual(before)
  })

  it('SKN-4 历史行漂移自愈：path / name 不符才修；一致时一次都不写', async () => {
    // home 迁移过、或内置目录随语言换了一版时，库里那一行还指着旧路径 —— 不纠正，
    // 打开的就是另一个根下的同名相对路径
    putSkill(tmp.defaultDir(), 'mine', { source: 'default' })
    putCarrier(SKILL_DEFAULT_PROJECT_ID, { name: 'Skills', path: '/old/home/.shuvix/skills' })

    await openSkillNote('mine')
    expect(db.projects.get(SKILL_DEFAULT_PROJECT_ID)?.path).toBe(tmp.defaultDir())
    const pathFixedUpdatedAt = db.projects.get(SKILL_DEFAULT_PROJECT_ID)!.updatedAt
    expect(pathFixedUpdatedAt).toBeGreaterThan(200)

    // 名字也漂了：两个字段一起修
    db.projects.set(SKILL_DEFAULT_PROJECT_ID, {
      ...db.projects.get(SKILL_DEFAULT_PROJECT_ID)!,
      name: 'Old Name',
      path: '/old/home/.shuvix/skills',
      updatedAt: 200
    })
    await openSkillNote('mine')
    expect(db.projects.get(SKILL_DEFAULT_PROJECT_ID)).toMatchObject({
      path: tmp.defaultDir(),
      name: 'Skills'
    })
    const bothFixedUpdatedAt = db.projects.get(SKILL_DEFAULT_PROJECT_ID)!.updatedAt
    expect(bothFixedUpdatedAt).toBeGreaterThan(200)

    // 已经一致：timestamps 不动
    await openSkillNote('mine')
    expect(db.projects.get(SKILL_DEFAULT_PROJECT_ID)!.updatedAt).toBe(bothFixedUpdatedAt)
    expect(db.projects.size).toBe(1)
  })

  it('SKN-5 注册表里没有这个名字：直接抛，不 ensure 项目、不查会话', async () => {
    // `name` 来自渲染进程，按不可信入参处理：清单是上一轮扫描的，技能目录可能刚被删掉
    await expect(openSkillNote('nope')).rejects.toThrow(/Skill "nope" not found/)
    expect(projectService.ensureProject).not.toHaveBeenCalled()
    expect(sessionDao.findByProjectAndNotebookPath).not.toHaveBeenCalled()
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('SKN-6 名字在、SKILL.md 不在盘上（含「一个叫 SKILL.md 的目录」）：抛且不留承载项目', async () => {
    // 只查「注册表里有」会放行：建出一条打开就报错、却永远复用的笔记本会话
    const gone = join(tmp.defaultDir(), 'gone')
    mkdirSync(gone, { recursive: true })
    registry.skills.push({
      name: 'gone',
      description: '',
      content: '',
      basePath: gone,
      isEnabled: true,
      source: 'default'
    })
    // 同名目录：existsSync 为真、isFile 为假
    const decoy = join(tmp.defaultDir(), 'decoy')
    mkdirSync(join(decoy, 'SKILL.md'), { recursive: true })
    registry.skills.push({
      name: 'decoy',
      description: '',
      content: '',
      basePath: decoy,
      isEnabled: true,
      source: 'default'
    })

    await expect(openSkillNote('gone')).rejects.toThrow(/Skill file not found: gone\/SKILL\.md/)
    await expect(openSkillNote('decoy')).rejects.toThrow(/Skill file not found: decoy\/SKILL\.md/)
    expect(projectService.ensureProject).not.toHaveBeenCalled()
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('SKN-7 目录名与 frontmatter name 不同：按 basePath 的最后一段拼路径，照样打得开', async () => {
    // 技能的 name 来自 SKILL.md 的 frontmatter（解析不出才回落目录名），所以 `my-dir` 里
    // 写 `name: other` 时两者不等。按名字拼路径会拼出一个不存在的文件 —— 点开毫无反应
    putSkill(tmp.defaultDir(), 'my-dir', { name: 'other', source: 'default' })

    const session = await openSkillNote('other')
    expect(session.projectId).toBe(SKILL_DEFAULT_PROJECT_ID)
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: SKILL_DEFAULT_PROJECT_ID,
      notebookPath: 'my-dir/SKILL.md',
      title: 'my-dir'
    })
  })

  it('SKN-8 项目级技能没有承载项目：抛 has no notebook carrier，不 ensure 项目', async () => {
    // 项目级技能随当前会话的项目变，而侧栏那一组是全局的 —— 它根本不在清单里，
    // 这条守的是「有人绕过 UI 直接按名字调」的那条路
    const dir = join(tmp.state.base, 'proj', '.claude', 'skills', 'local')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: local\n---\n\nBODY.\n')
    registry.skills.push({
      name: 'local',
      description: '',
      content: '',
      basePath: dir,
      isEnabled: true,
      source: 'project'
    })

    await expect(openSkillNote('local')).rejects.toThrow(/Skill "local" has no notebook carrier/)
    expect(projectService.ensureProject).not.toHaveBeenCalled()
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('SKN-8b 外部技能的目录已从配置里移除：同样答「没有承载项目」，不 ensure 项目', async () => {
    // carrierOf 按 dirName 回配置里找那一行 —— 找不到就没有根，拼不出 notebookPath 该相对谁
    const ext = addExternalDir('ext')
    putSkill(ext.path, 'tool', { name: 'ext:tool', source: 'external', dirName: 'ext' })
    registry.dirs = []

    await expect(openSkillNote('ext:tool')).rejects.toThrow(/has no notebook carrier/)
    expect(projectService.ensureProject).not.toHaveBeenCalled()
  })
})

describe('openSkillNote —— 共用目录（~/.claude/skills / ~/.agents/skills）', () => {
  it('SKN-14 共用技能进 `__skills:<组键>__` 载体（可编辑），根 = 那个共用目录；claude 与 agents 各一个载体', async () => {
    const agents = addSharedDir('agents')
    const claude = addSharedDir('claude')
    putSkill(agents.path, 'pdf', { name: 'agents:pdf', source: 'shared', dirName: 'agents' })
    putSkill(claude.path, 'review', { name: 'claude:review', source: 'shared', dirName: 'claude' })

    const pdf = await openSkillNote('agents:pdf')
    // id 逐字钉死：存量会话按它找承载项目，拼法一变就是一批找不到家的笔记
    expect(pdf.projectId).toBe('__skills:agents__')
    expect(pdf.workingDirectory).toBe(agents.path)
    expect(db.projects.get('__skills:agents__')).toMatchObject({
      name: 'Skills: agents',
      path: agents.path
    })
    expect(sessionService.create).toHaveBeenLastCalledWith({
      projectId: '__skills:agents__',
      notebookPath: 'pdf/SKILL.md',
      title: 'pdf'
    })
    // 共用目录是用户自己的文件 —— 笔记可编辑
    expect(isReadOnlySkillProjectId(pdf.projectId)).toBe(false)

    const review = await openSkillNote('claude:review')
    expect(review.projectId).toBe('__skills:claude__')
    expect(review.workingDirectory).toBe(claude.path)
    expect(review.projectId).not.toBe(pdf.projectId)
    expect(db.projects.get('__skills:claude__')).toMatchObject({
      name: 'Skills: claude',
      path: claude.path
    })
    expect(db.sessions.map((s) => `${s.projectId}|${s.notebookPath}`)).toEqual([
      '__skills:agents__|pdf/SKILL.md',
      '__skills:claude__|review/SKILL.md'
    ])
    // 不会去外部目录那张表里找
    expect(db.projects.size).toBe(2)
  })

  it('SKN-15 共用技能的目录不在 listSharedDirs 里（被同名 / 同路径的外部目录占着）：抛 has no notebook carrier，不 ensure 项目', async () => {
    // 扫描与打开之间那一刻，用户加回了一个早先的外部目录 —— 共用那一组让出去了，没有根可依
    const dir = tmp.sharedDir('agents')
    putSkill(dir, 'pdf', { name: 'agents:pdf', source: 'shared', dirName: 'agents' })
    addSharedDir('claude')

    await expect(openSkillNote('agents:pdf')).rejects.toThrow(/has no notebook carrier/)
    expect(projectService.ensureProject).not.toHaveBeenCalled()
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('SKN-16 已有的 `__skills:claude__` 载体行指着别处：改指回共用目录，不另插一行', async () => {
    // home 迁移过、或那一行是早先同名外部目录留下的：不纠正，打开的就是另一个根下的同名相对路径
    const claude = addSharedDir('claude')
    putSkill(claude.path, 'review', { name: 'claude:review', source: 'shared', dirName: 'claude' })
    putCarrier('__skills:claude__', { name: 'Skills: claude', path: '/old/home/.claude/skills' })

    const session = await openSkillNote('claude:review')
    expect(session.projectId).toBe('__skills:claude__')
    expect(session.workingDirectory).toBe(claude.path)
    expect(db.projects.get('__skills:claude__')).toMatchObject({ path: claude.path })
    expect(db.projects.size).toBe(1)
  })
})

describe('dropExternalSkillCarrier —— 移除外部目录的级联', () => {
  it('SKN-9 先删会话再删项目行：会话按 id 集合断，项目行恰删一次且在其后', () => {
    // 顺序反了就会留下一批指向已删项目的孤儿会话（项目没了，工作目录解析不出来）
    const id = skillExternalProjectId('ext')
    putCarrier(id, { name: 'Skills: ext', path: tmp.externalDir('ext') })
    const notes = [putNote(id, 'a/SKILL.md'), putNote(id, 'b/SKILL.md'), putNote(id, 'c/SKILL.md')]

    return dropExternalSkillCarrier('ext').then(() => {
      // 断集合而不是次数：删几条由夹具决定，删对了哪几条才是契约
      const deleted = vi.mocked(sessionService.delete).mock.calls.map(([sid]) => sid)
      expect(new Set(deleted)).toEqual(new Set(notes.map((n) => n.id)))
      expect(projectService.delete).toHaveBeenCalledTimes(1)
      expect(projectService.delete).toHaveBeenCalledWith(id)
      expect(db.projects.has(id)).toBe(false)
    })
  })

  it('SKN-10 只删这一个载体：同时存在的另一个外部目录与默认目录的笔记原封不动', () => {
    // 级联若按前缀匹配（`__skills:` 开头一律算）或干脆清空，别的目录的笔记会一起没
    const ext = skillExternalProjectId('ext')
    const other = skillExternalProjectId('other')
    putCarrier(ext, { path: tmp.externalDir('ext') })
    putCarrier(other, { path: tmp.externalDir('other') })
    putCarrier(SKILL_DEFAULT_PROJECT_ID, { path: tmp.defaultDir() })
    const mine = putNote(ext, 'a/SKILL.md')
    const kept = [putNote(other, 'b/SKILL.md'), putNote(SKILL_DEFAULT_PROJECT_ID, 'c/SKILL.md')]

    return dropExternalSkillCarrier('ext').then(() => {
      expect(vi.mocked(sessionService.delete).mock.calls).toEqual([[mine.id]])
      expect(db.sessions.map((s) => s.id)).toEqual(kept.map((n) => n.id))
      expect(vi.mocked(projectService.delete).mock.calls).toEqual([[ext]])
      expect(db.projects.has(other)).toBe(true)
      expect(db.projects.has(SKILL_DEFAULT_PROJECT_ID)).toBe(true)
    })
  })

  it('SKN-11 承载项目不存在：no-op、不抛、不查会话', async () => {
    // 一个从没被点开过的外部目录就是这样（承载项目按需插入）——移除它不该炸
    await expect(dropExternalSkillCarrier('never-opened')).resolves.toBeUndefined()
    expect(sessionDao.findByProjectId).not.toHaveBeenCalled()
    expect(sessionService.delete).not.toHaveBeenCalled()
    expect(projectService.delete).not.toHaveBeenCalled()
  })
})

describe('syncSkillBuiltinProject —— 内置目录随界面语言换一版', () => {
  it('SKN-12 没有承载行时什么都不做：不 ensure 项目', async () => {
    // 内置载体按需插入（点开一份内置技能才有）。切语言时凭空插一行，项目表里就会多出
    // 一行没人打开过的隐藏项目
    await syncSkillBuiltinProject()
    expect(projectService.ensureProject).not.toHaveBeenCalled()
  })

  it('SKN-13 有承载行则改指到当前语言目录，name 不变', async () => {
    // 技能目录名各语言相同，所以已经开着的笔记 notebookPath 不变，读到的就是新语言那份文件
    // （与内置知识库同策，与按文件后缀分语言的 agent 档案刻意不同）
    putCarrier(SKILL_BUILTIN_PROJECT_ID, { name: 'Builtin Skills', path: tmp.builtinDir() })
    const enDir = tmp.builtinDir()

    tmp.state.builtinLang = 'zh'
    await syncSkillBuiltinProject()

    expect(projectService.ensureProject).toHaveBeenCalledWith({
      id: SKILL_BUILTIN_PROJECT_ID,
      name: 'Builtin Skills',
      path: tmp.builtinDir()
    })
    const row = db.projects.get(SKILL_BUILTIN_PROJECT_ID)!
    expect(row.path).not.toBe(enDir)
    expect(row.name).toBe('Builtin Skills')
    expect(db.projects.size).toBe(1)
  })
})

describe('多运行环境技能笔记本载体与级联清理（SN-01..05）', () => {
  const makeStatClient = (
    existingFiles: Set<string>,
    isClosed = false
  ): { client: ExecClient; stat: ReturnType<typeof vi.fn> } => {
    const stat = vi.fn(async (filePath: string) => ({
      exists: existingFiles.has(filePath),
      is_file: existingFiles.has(filePath),
      is_dir: false
    }))
    return {
      client: { isClosed, stat } as unknown as ExecClient,
      stat
    }
  }

  it('SN-01 openSkillNote(name, title, "uk-1") 为默认/共用/外部技能建专属载体、经 uk-1 ExecClient.stat 校验并传 runtimeEnvId', async () => {
    tmp.state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    tmp.state.envDefaultDir.set('uk-1', '/home/guest/.shuvix/skills')
    tmp.state.envSharedDirs.set('uk-1', [{ name: 'claude', path: '/home/guest/.claude/skills' }])
    tmp.state.envExternalDirs.set('uk-1', [{ name: 'ext', path: '/opt/ext-skills' }])
    tmp.state.envSkills.set('uk-1', [
      {
        name: 'deploy',
        description: 'Deploy',
        content: 'Body',
        basePath: '/home/guest/.shuvix/skills/deploy',
        isEnabled: true,
        source: 'default'
      },
      {
        name: 'claude:review',
        description: 'Review',
        content: 'Body',
        basePath: '/home/guest/.claude/skills/review',
        isEnabled: true,
        source: 'shared',
        dirName: 'claude'
      },
      {
        name: 'ext:lint',
        description: 'Lint',
        content: 'Body',
        basePath: '/opt/ext-skills/lint-dir',
        isEnabled: true,
        source: 'external',
        dirName: 'ext'
      }
    ])

    const { client, stat } = makeStatClient(
      new Set([
        '/home/guest/.shuvix/skills/deploy/SKILL.md',
        '/home/guest/.claude/skills/review/SKILL.md',
        '/opt/ext-skills/lint-dir/SKILL.md'
      ])
    )
    tmp.state.envClients.set('uk-1', client)

    const sDef = await openSkillNote('deploy', 'Deploy Title', 'uk-1')
    expect(sDef.projectId).toBe('__skills:uk-1:default__')
    expect(sDef.workingDirectory).toBe('/home/guest/.shuvix/skills')
    expect(stat).toHaveBeenCalledWith('/home/guest/.shuvix/skills/deploy/SKILL.md')
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: '__skills:uk-1:default__',
      notebookPath: 'deploy/SKILL.md',
      title: 'Deploy Title',
      runtimeEnvId: 'uk-1'
    })

    const sShared = await openSkillNote('claude:review', undefined, 'uk-1')
    expect(sShared.projectId).toBe('__skills:uk-1:claude__')
    expect(stat).toHaveBeenCalledWith('/home/guest/.claude/skills/review/SKILL.md')
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: '__skills:uk-1:claude__',
      notebookPath: 'review/SKILL.md',
      title: 'review',
      runtimeEnvId: 'uk-1'
    })

    const sExt = await openSkillNote('ext:lint', undefined, 'uk-1')
    expect(sExt.projectId).toBe('__skills:uk-1:ext__')
    expect(stat).toHaveBeenCalledWith('/opt/ext-skills/lint-dir/SKILL.md')
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: '__skills:uk-1:ext__',
      notebookPath: 'lint-dir/SKILL.md',
      title: 'lint-dir',
      runtimeEnvId: 'uk-1'
    })
  })

  it('SN-02 host 与 uk-1 同名默认技能 deploy 产生独立会话且互不覆盖，同环境二次打开复用会话', async () => {
    putSkill(tmp.defaultDir(), 'deploy', { source: 'default', name: 'deploy' })

    tmp.state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    tmp.state.envDefaultDir.set('uk-1', '/home/guest/.shuvix/skills')
    tmp.state.envSkills.set('uk-1', [
      {
        name: 'deploy',
        description: '',
        content: '',
        basePath: '/home/guest/.shuvix/skills/deploy',
        isEnabled: true,
        source: 'default'
      }
    ])
    const { client } = makeStatClient(new Set(['/home/guest/.shuvix/skills/deploy/SKILL.md']))
    tmp.state.envClients.set('uk-1', client)

    const hostFirst = await openSkillNote('deploy', undefined, 'host')
    const ukFirst = await openSkillNote('deploy', undefined, 'uk-1')
    expect(hostFirst.id).not.toBe(ukFirst.id)
    expect(hostFirst.projectId).toBe(SKILL_DEFAULT_PROJECT_ID)
    expect(ukFirst.projectId).toBe(skillDefaultProjectId('uk-1'))

    const hostSecond = await openSkillNote('deploy', undefined, 'host')
    const ukSecond = await openSkillNote('deploy', undefined, 'uk-1')
    expect(hostSecond.id).toBe(hostFirst.id)
    expect(ukSecond.id).toBe(ukFirst.id)
    expect(sessionService.create).toHaveBeenCalledTimes(2)
  })

  it('SN-03 openSkillNote("builtin:drawing", "Drawing", "uk-1") 走 SKILL_BUILTIN_PROJECT_ID 与控制面本地 fs，不传 runtimeEnvId 且不调 ExecClient', async () => {
    putSkill(tmp.builtinDir(), 'drawing', {
      source: 'builtin',
      name: 'builtin:drawing',
      dirName: 'builtin'
    })
    tmp.state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    const { client, stat } = makeStatClient(new Set())
    tmp.state.envClients.set('uk-1', client)

    const note = await openSkillNote('builtin:drawing', 'Drawing', 'uk-1')
    expect(note.projectId).toBe(SKILL_BUILTIN_PROJECT_ID)
    expect(note.workingDirectory).toBe(tmp.builtinDir())
    expect(stat).not.toHaveBeenCalled()
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: SKILL_BUILTIN_PROJECT_ID,
      notebookPath: 'drawing/SKILL.md',
      title: 'Drawing'
    })
  })

  it('SN-04 离线非默认环境 openSkillNote 清晰报错且不冷启', async () => {
    tmp.state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    tmp.state.envDefaultDir.set('uk-1', '/home/guest/.shuvix/skills')
    tmp.state.envSkills.set('uk-1', [
      {
        name: 'deploy',
        description: '',
        content: '',
        basePath: '/home/guest/.shuvix/skills/deploy',
        isEnabled: true,
        source: 'default'
      }
    ])

    await expect(openSkillNote('deploy', undefined, 'uk-1')).rejects.toThrow(/not running/i)
    expect(tmp.state.driverEnsureClient).not.toHaveBeenCalled()
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('SN-05 dropExternalSkillCarrier(dirName, envId) 与 dropEnvSkillCarriers(envId) 精确级联清理，传 host 为空操作', async () => {
    const uk1Def = skillDefaultProjectId('uk-1')
    const uk1Ext = skillExternalProjectId('ext', 'uk-1')
    const uk1Claude = skillExternalProjectId('claude', 'uk-1')
    const uk10Def = skillDefaultProjectId('uk-10')
    const hostExt = skillExternalProjectId('ext', 'host')

    for (const id of [
      SKILL_DEFAULT_PROJECT_ID,
      SKILL_BUILTIN_PROJECT_ID,
      hostExt,
      uk1Def,
      uk1Ext,
      uk1Claude,
      uk10Def,
      'proj-normal'
    ]) {
      putCarrier(id)
      putNote(id, 'a/SKILL.md')
    }

    // 1. dropExternalSkillCarrier 仅删 uk-1 的 ext
    await dropExternalSkillCarrier('ext', 'uk-1')
    expect(db.projects.has(uk1Ext)).toBe(false)
    expect(db.projects.has(hostExt)).toBe(true)
    expect(db.projects.has(uk1Def)).toBe(true)
    expect(db.projects.has(uk1Claude)).toBe(true)

    // 2. dropEnvSkillCarriers('host') 为空操作
    vi.mocked(projectService.delete).mockClear()
    await dropEnvSkillCarriers('host')
    expect(projectService.delete).not.toHaveBeenCalled()

    // 3. dropEnvSkillCarriers('uk-1') 仅删 uk-1 剩余载体，不影响 host / builtin / uk-10 / 普通项目
    await dropEnvSkillCarriers('uk-1')
    expect(db.projects.has(uk1Def)).toBe(false)
    expect(db.projects.has(uk1Claude)).toBe(false)
    expect(db.projects.has(SKILL_DEFAULT_PROJECT_ID)).toBe(true)
    expect(db.projects.has(SKILL_BUILTIN_PROJECT_ID)).toBe(true)
    expect(db.projects.has(hostExt)).toBe(true)
    expect(db.projects.has(uk10Def)).toBe(true)
    expect(db.projects.has('proj-normal')).toBe(true)
  })
})
