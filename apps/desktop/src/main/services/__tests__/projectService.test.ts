/**
 * projectService —— 桌面宿主接在共享 ProjectService 上的契约。
 *
 * 共享 service / 桌面校验与事件端口用真的，只有共享 ProjectDao 的 SQL repository 换成内存行表；
 * 旧 desktop projectDao 只作为已安装的同步只读 facade 接受断言。隐藏项目仍覆盖六个载体：
 * 旧 wiki、知识库，以及 REGISTRY_NOTE_PROJECT_IDS 中的注册表目录。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { validate as validUuid, version as uuidVersion } from 'uuid'
import { KNOWLEDGE_PROJECT_ID, KNOWLEDGE_USER_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import type { Project } from '../../types'

const repository = vi.hoisted(() => ({
  rows: new Map<string, Project>(),
  findAll: vi.fn(async (): Promise<Project[]> => []),
  findById: vi.fn(async (_id: string): Promise<Project | undefined> => undefined),
  findByPath: vi.fn(async (_path: string): Promise<Project | undefined> => undefined),
  insert: vi.fn(async (_project: Project): Promise<void> => undefined),
  update: vi.fn(
    async (_id: string, _fields: Partial<Project>, _updatedAt: number): Promise<void> => undefined
  ),
  deleteById: vi.fn(async (_id: string): Promise<void> => undefined)
}))

const events = vi.hoisted(() => ({ publish: vi.fn() }))
const lifecycle = vi.hoisted(() => ({
  deleteSession: vi.fn(async (_id: string, _scope?: { projectId: string }) => undefined as void)
}))

vi.mock('@shuvix/app-storage', async () => {
  const actual = await vi.importActual<typeof import('@shuvix/app-storage')>('@shuvix/app-storage')
  class MemoryProjectDao {
    async findAll(): Promise<Project[]> {
      return repository.findAll()
    }
    async findById(id: string): Promise<Project | undefined> {
      return repository.findById(id)
    }
    async findByPath(path: string): Promise<Project | undefined> {
      return repository.findByPath(path)
    }
    async insert(project: Project): Promise<void> {
      return repository.insert(project)
    }
    async update(id: string, fields: Partial<Project>, updatedAt: number): Promise<void> {
      return repository.update(id, fields, updatedAt)
    }
    async updateMany(
      updates: ReadonlyArray<{
        id: string
        fields: Partial<Project>
        updatedAt: number
      }>
    ): Promise<void> {
      for (const update of updates) {
        await repository.update(update.id, update.fields, update.updatedAt)
      }
    }
    async deleteById(id: string): Promise<void> {
      return repository.deleteById(id)
    }
  }
  return { ...actual, ProjectDao: MemoryProjectDao }
})
vi.mock('../../dao/database', () => ({
  databaseManager: { getSharedBusinessExecutor: vi.fn(() => ({})) }
}))
vi.mock('../../dao/settingsDao', () => ({ desktopSettingsReady: Promise.resolve(44) }))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: events.publish } }))
vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    findAll: vi.fn(() => []),
    findByProjectId: vi.fn(() => []),
    updateSettings: vi.fn(),
    updateSettingsMany: vi.fn(),
    removeSettingsKey: vi.fn()
  }
}))

import { projectDao } from '../../dao/projectDao'
import { sessionRecords } from '../sessionRecords'

const registry = vi.hoisted(() => ({ userDir: '' }))
vi.mock('../../utils/paths', () => ({
  getDefaultAgentsDir: () => registry.userDir,
  getBuiltinAgentsDir: () =>
    `${__dirname}/../../../../../../packages/agent-runtime/src/subagent/builtinAgents/md`
}))
vi.mock('electron', () => ({ shell: { openPath: vi.fn() } }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

let projectService: (typeof import('../projectService'))['projectService']
let desktopProjectsReady: (typeof import('../projectService'))['desktopProjectsReady']
let installProjectSessionDeletion: (typeof import('../projectService'))['installProjectSessionDeletion']

const clone = <T>(value: T): T => structuredClone(value)
const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id,
  path: `/p/${id}`,
  systemPrompt: '',
  settings: {},
  archivedAt: 0,
  createdAt: 1,
  updatedAt: 1,
  ...over
})

async function seed(...rows: Project[]): Promise<void> {
  repository.rows = new Map(rows.map((row) => [row.id, clone(row)]))
  await projectService.init()
}

beforeAll(async () => {
  // AgentService 在导入时捕获目录；用真实注册表解析临时档案，不读用户 HOME。
  registry.userDir = mkdtempSync(join(tmpdir(), 'shuvix-project-agents-'))
  for (const [file, name, label] of [
    ['profile-one', 'project-a', '项目助手 A'],
    ['profile-two', 'project-b', undefined]
  ]) {
    writeFileSync(
      join(registry.userDir, `${file}.md`),
      [
        '---',
        'shuvix: agent v1',
        `name: ${name}`,
        'description: project default test fixture',
        ...(label ? [`shuvix-displayName: ${label}`] : []),
        '---',
        '',
        'Project assistant.',
        ''
      ].join('\n')
    )
  }

  repository.findAll.mockImplementation(async () =>
    [...repository.rows.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(clone)
  )
  repository.findById.mockImplementation(async (id) => clone(repository.rows.get(id)))
  repository.findByPath.mockImplementation(async (path) =>
    clone([...repository.rows.values()].find((row) => row.path === path))
  )
  repository.insert.mockImplementation(async (row) => {
    repository.rows.set(row.id, clone(row))
  })
  repository.update.mockImplementation(async (id, fields, updatedAt) => {
    const row = repository.rows.get(id)
    if (row) repository.rows.set(id, { ...row, ...clone(fields), updatedAt })
  })
  repository.deleteById.mockImplementation(async (id) => {
    repository.rows.delete(id)
  })
  ;({ projectService, desktopProjectsReady, installProjectSessionDeletion } =
    await import('../projectService'))
  installProjectSessionDeletion(lifecycle.deleteSession)
  await desktopProjectsReady()
})

afterAll(() => {
  rmSync(registry.userDir, { recursive: true, force: true })
})

beforeEach(async () => {
  vi.clearAllMocks()
  repository.rows.clear()
  vi.mocked(sessionRecords.findAll).mockReturnValue([])
  vi.mocked(sessionRecords.findByProjectId).mockReturnValue([])
  lifecycle.deleteSession.mockImplementation(async () => undefined)
  await projectService.init()
})

describe('projectService — ready 与同步只读 facade', () => {
  it('PS-0 create 使用 UUID v7；ready 后同步 facade 与 service 读同一 committed 快照', async () => {
    const created = await projectService.create({ path: '/tmp/shuvix-unit/ready', name: 'Ready' })

    expect(validUuid(created.id)).toBe(true)
    expect(uuidVersion(created.id)).toBe(7)
    expect(projectDao.findById(created.id)).toEqual(created)
    expect(projectService.getById(created.id)).toEqual(created)
    expect(projectDao.findAllActive()).toEqual([created])

    const updated = await projectService.update(created.id, { name: 'Renamed', archived: true })
    expect(updated).toMatchObject({ success: true, changed: true })
    expect(projectDao.findById(created.id)?.name).toBe('Renamed')
    expect(projectDao.findAllActive()).toEqual([])
    expect(projectDao.findAllArchived().map(({ id }) => id)).toEqual([created.id])
    expect(events.publish).toHaveBeenCalledTimes(2)
    expect(events.publish).toHaveBeenCalledWith({ type: 'project.changed' })
  })

  it('update 不存在不伪成功；create / update / delete 的 repository 错误原样传播且不广播成功事件', async () => {
    await expect(projectService.update('missing', { name: 'nope' })).resolves.toEqual({
      success: false,
      changed: false
    })
    expect(repository.update).not.toHaveBeenCalled()
    expect(events.publish).not.toHaveBeenCalled()

    const createFailure = new Error('insert failed')
    repository.insert.mockRejectedValueOnce(createFailure)
    await expect(projectService.create({ path: '/tmp/shuvix-unit/fail-create' })).rejects.toBe(
      createFailure
    )
    const created = await projectService.create({ path: '/tmp/shuvix-unit/fail-update' })
    events.publish.mockClear()
    const updateFailure = new Error('update failed')
    repository.update.mockRejectedValueOnce(updateFailure)
    await expect(projectService.update(created.id, { name: 'no' })).rejects.toBe(updateFailure)
    const deleteFailure = new Error('delete failed')
    repository.deleteById.mockRejectedValueOnce(deleteFailure)
    await expect(projectService.delete(created.id)).rejects.toBe(deleteFailure)
    expect(events.publish).not.toHaveBeenCalled()
  })
})

describe('projectService — 隐藏项目', () => {
  it('PS-1 list / listArchived 隐去知识库与注册表目录，其余保持 repository 的顺序', async () => {
    const p1 = project('p1')
    const p2 = project('p2')
    const p3 = project('p3', { archivedAt: 5 })
    const userKnowledge = project(KNOWLEDGE_USER_PROJECT_ID)
    const knowledge = project(KNOWLEDGE_PROJECT_ID, { archivedAt: 5 })
    const bots = project(REGISTRY_NOTE_PROJECT_IDS.bot)
    const agents = project(REGISTRY_NOTE_PROJECT_IDS.agent)
    const policies = project(REGISTRY_NOTE_PROJECT_IDS.policy, { archivedAt: 5 })
    const hooks = project(REGISTRY_NOTE_PROJECT_IDS.hook)
    await seed(bots, p1, userKnowledge, agents, p2, policies, knowledge, hooks)
    // init 的 committed 顺序由 repository 决定；这里显式给 updatedAt 排成 active / archived 两组。
    await seed(
      ...[bots, p1, userKnowledge, agents, p2].map((row, index) => ({
        ...row,
        updatedAt: 100 - index
      })),
      ...[knowledge, hooks, p3, policies].map((row, index) => ({
        ...row,
        archivedAt: 5,
        updatedAt: 50 - index
      }))
    )

    expect(projectService.list()).toEqual([
      expect.objectContaining({ id: 'p1' }),
      expect.objectContaining({ id: 'p2' })
    ])
    expect(projectService.listArchived()).toEqual([expect.objectContaining({ id: 'p3' })])
  })

  it('PS-2 getById 不过滤隐藏项目；未知 id → undefined', async () => {
    const hidden = [
      KNOWLEDGE_PROJECT_ID,
      KNOWLEDGE_USER_PROJECT_ID,
      ...Object.values(REGISTRY_NOTE_PROJECT_IDS)
    ].map((id) => project(id))
    await seed(...hidden)

    for (const row of hidden) expect(projectService.getById(row.id), row.id).toEqual(row)
    expect(projectService.getById('nope')).toBeUndefined()
  })

  it('隐藏载体 ensureProject 创建与 name / path 自愈都不发 project.changed', async () => {
    const id = REGISTRY_NOTE_PROJECT_IDS.policy
    const created = await projectService.ensureProject({
      id,
      name: 'Policies',
      path: '/old/policies',
      systemPrompt: '',
      settings: {}
    })
    expect(created.id).toBe(id)
    expect(events.publish).not.toHaveBeenCalled()

    const healed = await projectService.ensureProject({
      id,
      name: 'Security Policies',
      path: '/new/./policies/',
      systemPrompt: '',
      settings: {}
    })
    expect(healed).toMatchObject({ id, name: 'Security Policies', path: '/new/policies' })
    expect(projectService.getById(id)).toEqual(healed)
    expect(repository.insert).toHaveBeenCalledTimes(1)
    expect(repository.update).toHaveBeenCalledTimes(1)
    expect(events.publish).not.toHaveBeenCalled()
  })
})

describe('projectService — 按名字找项目（bot 触发绑定的 project 键）', () => {
  it('PN-1 projectsNamed：trim、不分大小写，只看没归档且不含隐藏项目；同名几个回几个', async () => {
    const tiny = project('p1', { name: 'tiny-cli', updatedAt: 4 })
    const tinyUpper = project('p2', { name: ' Tiny-CLI ', updatedAt: 3 })
    const other = project('p3', { name: 'tiny-cli-2', updatedAt: 2 })
    const hidden = project(REGISTRY_NOTE_PROJECT_IDS.bot, { name: 'tiny-cli', updatedAt: 1 })
    await seed(tiny, other, hidden, tinyUpper, project('p4', { name: 'archived', archivedAt: 5 }))

    expect(projectService.projectsNamed('TINY-cli ')).toEqual([tiny, tinyUpper])
    expect(projectService.projectsNamed('tiny-cli-2')).toEqual([other])
    expect(projectService.projectsNamed('archived')).toEqual([])
    expect(projectService.projectsNamed('nope')).toEqual([])
  })
})

describe('projectService — settings 合并（PS-3 / PS-4）', () => {
  it('PS-3 update 的 settings 是合并不是覆盖；空知识库数组也表示明确选择', async () => {
    const existing = {
      enabledTools: ['mcp:a'],
      tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] }
    }
    await seed(
      project('p1', { settings: existing }),
      project('p2', { settings: existing }),
      project('p3', { settings: existing })
    )

    await projectService.update('p1', { knowledgeBases: ['notes'] })
    expect(projectService.getById('p1')?.settings).toEqual({
      ...existing,
      knowledgeBases: ['notes']
    })

    await projectService.update('p2', { enabledTools: ['mcp:b'] })
    expect(projectService.getById('p2')?.settings).toEqual({
      ...existing,
      enabledTools: ['mcp:b']
    })
    expect(projectService.getById('p2')?.settings).not.toHaveProperty('knowledgeBases')

    await projectService.update('p3', { knowledgeBases: [] })
    expect(projectService.getById('p3')?.settings.knowledgeBases).toEqual([])
  })

  it('PS-4 create 带 knowledgeBases（含空数组）落进 settings；不带则该键不存在', async () => {
    const withBases = await projectService.create({
      path: '/tmp/shuvix-unit/p-a',
      knowledgeBases: ['notes', 'project']
    })
    expect(withBases.settings.knowledgeBases).toEqual(['notes', 'project'])

    const empty = await projectService.create({ path: '/tmp/shuvix-unit/p-b', knowledgeBases: [] })
    expect(empty.settings).toHaveProperty('knowledgeBases', [])

    const omitted = await projectService.create({ path: '/tmp/shuvix-unit/p-c' })
    expect(omitted.settings).not.toHaveProperty('knowledgeBases')
  })
})

describe('projectService — 改路径时引用它的会话的路径快照跟着搬（PH-2）', () => {
  type Row = { id: string; projectId: string | null; settings: Record<string, unknown> }
  const seedSessions = (rows: Row[]): void => {
    vi.mocked(sessionRecords.findAll).mockReturnValue(rows as never)
  }
  const rewrites = (): unknown[][] => vi.mocked(sessionRecords.updateSettingsMany).mock.calls

  it('PH-2 只改引用 p1、快照与新路径不同的会话；新路径按 resolve 规范化后写', async () => {
    await seed(project('p1'))
    seedSessions([
      {
        id: 'bot',
        projectId: null,
        settings: { bot: 'scout', workProject: 'p1', workingDirectory: '/old' }
      },
      { id: 'child', projectId: null, settings: { workProject: ' p1 ', workingDirectory: '/old' } },
      { id: 'no-snap', projectId: null, settings: { bot: 'scout', workProject: 'p1' } },
      { id: 'same', projectId: null, settings: { workProject: 'p1', workingDirectory: '/new/p1' } },
      { id: 'member', projectId: 'p1', settings: { enabledTools: [] } },
      { id: 'other', projectId: null, settings: { workProject: 'p2', workingDirectory: '/old' } },
      { id: 'blank', projectId: null, settings: { workProject: '  ', workingDirectory: '/old' } },
      { id: 'temp', projectId: null, settings: { workingDirectory: '/old' } }
    ])

    await projectService.update('p1', { path: '/new/./p1/' })

    expect(projectService.getById('p1')?.path).toBe('/new/p1')
    expect(rewrites()).toEqual([[['bot', 'child', 'no-snap'], { workingDirectory: '/new/p1' }]])
    expect(sessionRecords.updateSettings).not.toHaveBeenCalled()
  })

  it('PH-2 不改路径就不扫会话', async () => {
    await seed(project('p1'))
    seedSessions([
      { id: 'bot', projectId: null, settings: { workProject: 'p1', workingDirectory: '/old' } }
    ])
    await projectService.update('p1', { name: 'Renamed', systemPrompt: 'x', knowledgeBases: [] })
    expect(sessionRecords.findAll).not.toHaveBeenCalled()
    expect(sessionRecords.updateSettingsMany).not.toHaveBeenCalled()
    expect(sessionRecords.updateSettings).not.toHaveBeenCalled()
  })
})

const INVALID_DEFAULTS = [
  'missing-profile',
  'permission-reviewer',
  'knowledge-writer',
  'work',
  'chat',
  'notebook',
  'bot',
  'tab'
]

describe('projectService — 项目默认智能体（DA-01）', () => {
  it('候选使用档案 name 和展示名，无展示名用 name，不含基座和宿主专用档案', () => {
    const options = projectService.agentOptions()
    expect(options).toEqual(
      expect.arrayContaining([
        { name: 'project-a', label: '项目助手 A' },
        { name: 'project-b', label: 'project-b' },
        { name: 'coding', label: expect.any(String) }
      ])
    )
    for (const name of INVALID_DEFAULTS) {
      expect(options.map((option) => option.name)).not.toContain(name)
    }
  })

  it('create / update 写 name，省略保留设置，null 只清掉默认智能体', async () => {
    const path = '/tmp/shuvix-unit/default-agent'
    const otherSettings = { enabledTools: ['mcp:github'] }
    const created = await projectService.create({
      path,
      defaultAgent: 'project-a',
      ...otherSettings
    })
    expect(created.settings).toEqual({ ...otherSettings, defaultAgent: 'project-a' })
    expect((await projectService.create({ path: `${path}-plain` })).settings).not.toHaveProperty(
      'defaultAgent'
    )
    expect(
      (await projectService.create({ path: `${path}-null`, defaultAgent: null })).settings
    ).not.toHaveProperty('defaultAgent')

    await projectService.update(created.id, { defaultAgent: 'project-b' })
    const nextSettings = { ...otherSettings, defaultAgent: 'project-b' }
    expect(projectService.getById(created.id)?.settings).toEqual(nextSettings)

    await projectService.update(created.id, { name: 'Renamed', knowledgeBases: ['notes'] })
    expect(projectService.getById(created.id)).toMatchObject({
      name: 'Renamed',
      settings: { ...nextSettings, knowledgeBases: ['notes'] }
    })
    await projectService.update(created.id, { defaultAgent: null })
    expect(projectService.getById(created.id)?.settings).toEqual({
      ...otherSettings,
      knowledgeBases: ['notes']
    })
  })

  it.each(INVALID_DEFAULTS)('拒绝 %s：不创建，也不落任何同批更新', async (defaultAgent) => {
    const settings = { defaultAgent: 'project-a', enabledTools: ['mcp:database'] }
    await seed(project('p1', { settings }))
    const patch = { defaultAgent, name: 'Renamed', path: '/new/project', enabledTools: [] }

    await expect(projectService.create(patch)).rejects.toThrow(/project default/)
    await expect(projectService.update('p1', patch)).rejects.toThrow(/project default/)
    expect(repository.insert).not.toHaveBeenCalled()
    expect(repository.update).not.toHaveBeenCalled()
    expect(sessionRecords.findAll).not.toHaveBeenCalled()
    expect(projectService.getById('p1')?.settings).toEqual(settings)
  })
})

describe('projectService — 过滤固定内置 MCP 条目（CF-02）', () => {
  it('CF-02 create / update 剥离固定内置 MCP（含取反项），仅保留第三方与小组件', async () => {
    const raw = [
      'mcp:browser',
      '-mcp:ssh',
      'mcp:database',
      '-mcp:chrome',
      'mcp:github',
      '-mcp:slack',
      'mcp:widget-expense'
    ]
    const expected = ['mcp:github', '-mcp:slack', 'mcp:widget-expense']

    const created = await projectService.create({
      path: '/tmp/shuvix-unit/p-cf02',
      enabledTools: raw
    })
    expect(created.settings.enabledTools).toEqual(expected)

    await seed(project('p1', { settings: { knowledgeBases: ['notes'] } }))
    await projectService.update('p1', { enabledTools: raw })
    expect(projectService.getById('p1')?.settings).toEqual({
      knowledgeBases: ['notes'],
      enabledTools: expected
    })
  })
})

describe('projectService — updateMany / delete 生命周期', () => {
  it('updateMany 同批处理 active + archived，公开字段局部合并保留其他 settings，最多发一次事件', async () => {
    await seed(
      project('active', {
        settings: { enabledTools: ['mcp:old', 'mcp:keep'], knowledgeBases: ['kb'] }
      }),
      project('archived', {
        archivedAt: 5,
        settings: { enabledTools: ['-mcp:old'], defaultAgent: 'project-a' }
      }),
      project('untouched', { settings: { enabledTools: ['mcp:keep'] } })
    )

    await projectService.updateMany([
      { id: 'active', params: { enabledTools: ['mcp:keep'] } },
      { id: 'archived', params: { enabledTools: [] } }
    ])

    expect(projectService.getById('active')?.settings).toEqual({
      enabledTools: ['mcp:keep'],
      knowledgeBases: ['kb']
    })
    expect(projectService.getById('archived')?.settings).toEqual({
      enabledTools: [],
      defaultAgent: 'project-a'
    })
    expect(projectService.getById('untouched')?.updatedAt).toBe(1)
    expect(repository.update).toHaveBeenCalledTimes(2)
    expect(events.publish).toHaveBeenCalledTimes(1)
  })

  it('updateMany 公开 settings 直接拒绝：零写入/零事件；失败原样拒绝；空批也不发事件', async () => {
    await seed(project('p1'))
    await projectService.updateMany([])
    expect(events.publish).not.toHaveBeenCalled()

    await expect(
      projectService.updateMany([{ id: 'p1', params: { settings: { enabledTools: [] } } as never }])
    ).rejects.toThrow('Project settings cannot be set directly')
    expect(repository.update).not.toHaveBeenCalled()
    expect(events.publish).not.toHaveBeenCalled()

    await expect(
      projectService.updateMany([
        { id: 'p1', params: { name: 'changed before failure' } },
        { id: 'missing', params: { name: 'nope' } }
      ])
    ).rejects.toThrow('Project not found: missing')
    expect(projectService.getById('p1')?.name).toBe('p1')
    expect(events.publish).not.toHaveBeenCalled()
  })

  it('delete 只串行删成员根并每次传项目 scope，最后删项目并广播一次；失败不删项目也不广播', async () => {
    await seed(project('p1'))
    let members: Array<{ id: string; parentId: string | null }> = [
      { id: 'r1', parentId: null },
      { id: 'c1', parentId: 'r1' },
      { id: 'r2', parentId: null },
      { id: 'stray', parentId: 'elsewhere' }
    ]
    vi.mocked(sessionRecords.findByProjectId).mockImplementation(
      () => members.map((member) => ({ ...member })) as never
    )
    const calls: Array<{ id: string; scope: unknown }> = []
    lifecycle.deleteSession.mockImplementation(async (id, scope) => {
      calls.push({ id, scope })
      const doomed = new Set([id])
      let changed = true
      while (changed) {
        changed = false
        for (const member of members) {
          if (!doomed.has(member.id) && member.parentId && doomed.has(member.parentId)) {
            doomed.add(member.id)
            changed = true
          }
        }
      }
      members = members.filter((member) => !doomed.has(member.id))
    })

    let inPublish: string | undefined
    events.publish.mockImplementation(() => {
      inPublish = projectService.getById('p1')?.id
    })

    await projectService.delete('p1')
    expect(calls).toEqual([
      { id: 'r1', scope: { projectId: 'p1' } },
      { id: 'r2', scope: { projectId: 'p1' } },
      { id: 'stray', scope: { projectId: 'p1' } }
    ])
    expect(projectService.getById('p1')).toBeUndefined()
    expect(repository.deleteById).toHaveBeenCalledWith('p1')
    expect(events.publish).toHaveBeenCalledTimes(1)
    expect(inPublish).toBeUndefined()

    await seed(project('p2'))
    members = [
      { id: 'a', parentId: null },
      { id: 'b', parentId: null }
    ]
    events.publish.mockClear()
    const firstCallCount = lifecycle.deleteSession.mock.calls.length
    lifecycle.deleteSession.mockRejectedValueOnce(new Error('locked'))
    await expect(projectService.delete('p2')).rejects.toThrow('locked')
    expect(lifecycle.deleteSession.mock.calls.length).toBe(firstCallCount + 1)
    expect(repository.deleteById).toHaveBeenCalledTimes(1)
    expect(projectService.getById('p2')).toBeDefined()
    expect(events.publish).not.toHaveBeenCalled()
  })

  it('delete 清理挂起时出现迟到成员：释放后重新列出并清理，项目删除且恰一次事件；非成员不被传去删除', async () => {
    await seed(project('p1'))
    let members: Array<{ id: string; parentId: string | null }> = [{ id: 'r1', parentId: null }]
    vi.mocked(sessionRecords.findByProjectId).mockImplementation(
      () => members.map((member) => ({ ...member })) as never
    )
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const calls: string[] = []
    const scopes: unknown[] = []
    lifecycle.deleteSession.mockImplementation(async (id, scope) => {
      calls.push(id)
      scopes.push(scope)
      if (id === 'r1') await gate
      members = members.filter((member) => member.id !== id)
    })

    const deleting = projectService.delete('p1')
    await vi.waitFor(() => expect(calls).toEqual(['r1']))
    members.push({ id: 'late-root', parentId: null })
    expect(events.publish).not.toHaveBeenCalled()
    release()
    await deleting

    expect(calls).toEqual(['r1', 'late-root'])
    expect(scopes).toEqual([{ projectId: 'p1' }, { projectId: 'p1' }])
    expect(calls).not.toContain('stray')
    expect(projectService.getById('p1')).toBeUndefined()
    expect(repository.deleteById).toHaveBeenCalledWith('p1')
    expect(events.publish).toHaveBeenCalledTimes(1)
  })
})
