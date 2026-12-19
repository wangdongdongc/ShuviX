import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { SKILL_DEFAULT_PROJECT_ID } from '@shuvix/chat-protocol/skillNotes'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import { TRACKING_PROJECT_ID } from '@shuvix/chat-protocol/trackingNotes'
import { ProjectService } from '../projectService'
import {
  ProjectHasMembersError,
  ProjectMembershipBlockedError,
  ProjectUpdateCommitError
} from '../projectTypes'
import {
  deferred,
  makeMemoryContext,
  makeProject,
  makeProjectPorts,
  MemoryProjectRepository,
  registerProjectRepositoryContract
} from './projectTestSupport'

function pending<T>(promise: Promise<T>): Promise<{ settled: boolean; value?: T }> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  return Promise.resolve().then(() => ({ settled }))
}

describe('ProjectService · 内存 repository 契约', () => {
  registerProjectRepositoryContract(async () => {
    const context = makeMemoryContext()
    await context.service.init()
    return context
  })
})

describe('ProjectService · readiness 与快照隔离', () => {
  it('PS-01 init 前同步读抛错、异步写拒绝且不触 repository；init 成功后可用', async () => {
    const repository = new MemoryProjectRepository()
    const ports = makeProjectPorts()
    const service = new ProjectService(repository, ports)

    expect(() => service.findAll()).toThrow(/not ready/)
    expect(() => service.list()).toThrow(/not ready/)
    expect(() => service.getById('x')).toThrow(/not ready/)
    expect(() => service.pick('x', ['name'])).toThrow(/not ready/)
    await expect(service.create({ path: '/a' })).rejects.toThrow(/not ready/)
    await expect(service.update('x', { name: 'n' })).rejects.toThrow(/not ready/)
    await expect(service.ensureProject({ id: 'x', path: '/a' })).rejects.toThrow(/not ready/)
    await expect(service.delete('x')).rejects.toThrow(/not ready/)
    expect(repository.findAll).not.toHaveBeenCalled()
    expect(repository.insert).not.toHaveBeenCalled()
    expect(ports.publish).not.toHaveBeenCalled()

    await service.init()
    expect(service.list()).toEqual([])
  })

  it('PS-01b init 失败原错传播、状态 fail-closed；之后成功 init 可恢复', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1' })])
    const failure = new Error('database locked')
    context.repository.findAll.mockRejectedValueOnce(failure)
    const service = new ProjectService(context.repository, context.ports)

    await expect(service.init()).rejects.toBe(failure)
    expect(() => service.list()).toThrow('database locked')
    await expect(service.create({ path: '/a' })).rejects.toThrow('database locked')
    expect(context.publish).not.toHaveBeenCalled()

    await service.init()
    expect(service.getById('p1')?.id).toBe('p1')
  })

  it('PS-01c snapshot / pick / findAll 返回深拷贝，调用方变异不污染内部状态', async () => {
    const context = makeMemoryContext([
      makeProject({ id: 'p1', settings: { enabledTools: ['mcp:a'], tool: { envVars: [] } } })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const all = service.findAll()
    all[0].settings.enabledTools!.push('mcp:mutated')
    const picked = service.pick('p1', ['settings'])!
    picked.settings.enabledTools!.push('mcp:mutated-2')
    const byId = service.getById('p1')!
    byId.settings.enabledTools!.push('mcp:mutated-3')

    expect(service.getById('p1')?.settings.enabledTools).toEqual(['mcp:a'])
    expect(service.pick('p1', ['name'])).toEqual({ name: 'p1' })
  })

  it('PS-01d init 后读取数据库最新行（不缓存旧行）', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    // 旁路写入（如旧数据或另一连接提交）后再 init 必须看到它
    context.repository.rows.set('external', makeProject({ id: 'external', name: 'External' }))
    await service.init()
    expect(service.getById('external')?.name).toBe('External')
  })
})

describe('ProjectService · create 默认值与显式空值', () => {
  it('PS-02 默认 prompt/settings/archivedAt/createdAt=updatedAt；显式空数组保留；archived 创建进归档桶', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const plain = await service.create({ path: '/work/plain' })
    expect(plain).toMatchObject({
      name: 'plain',
      path: '/work/plain',
      systemPrompt: '',
      settings: {},
      archivedAt: 0
    })
    expect(plain.createdAt).toBe(plain.updatedAt)
    expect(plain.createdAt).toBe(context.now.mock.results.at(-1)?.value)
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(context.publish).toHaveBeenCalledWith()

    const explicit = await service.create({
      path: '/work/explicit',
      knowledgeBases: [],
      enabledTools: []
    })
    expect(explicit.settings).toHaveProperty('knowledgeBases', [])
    expect(explicit.settings).toHaveProperty('enabledTools', [])

    const archived = await service.create({ path: '/work/archived', archived: true })
    expect(archived.archivedAt).toBeGreaterThan(0)
    expect(service.list().map((p) => p.id)).not.toContain(archived.id)
    expect(service.listArchived().map((p) => p.id)).toContain(archived.id)
  })

  it('PS-02b 默认名称按原始 path；显式 name 不 trim；路径经 normalizePath', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const created = await service.create({ path: '  /raw/path/  ', name: '  kept  ' })
    expect(created.name).toBe('  kept  ')
    expect(created.path).toBe('/raw/path/')
  })
})

describe('ProjectService · update 合并、归档与路径', () => {
  let context: ReturnType<typeof makeMemoryContext>
  let service: ProjectService

  beforeEach(async () => {
    context = makeMemoryContext([
      makeProject({
        id: 'p1',
        name: 'P1',
        path: '/work/p1',
        systemPrompt: 'old',
        settings: {
          defaultAgent: 'coding',
          enabledTools: ['mcp:a'],
          knowledgeBases: ['kb1'],
          tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] }
        }
      })
    ])
    service = new ProjectService(context.repository, context.ports)
    await service.init()
  })

  it('PS-03 只改指定 settings 键；defaultAgent:null 只删该键，undefined 不动；返回值等于提交后快照', async () => {
    const result = await service.update('p1', { knowledgeBases: ['notes'] })
    expect(result.success).toBe(true)
    expect(result.changed).toBe(true)
    expect(result.project?.settings).toEqual({
      defaultAgent: 'coding',
      enabledTools: ['mcp:a'],
      knowledgeBases: ['notes'],
      tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] }
    })
    expect(service.getById('p1')).toEqual(result.project)
    expect(context.publish).toHaveBeenCalledTimes(1)

    await service.update('p1', { enabledTools: ['mcp:b'] })
    expect(service.getById('p1')?.settings).toMatchObject({
      enabledTools: ['mcp:b'],
      knowledgeBases: ['notes'],
      defaultAgent: 'coding'
    })

    await service.update('p1', { defaultAgent: null })
    expect(service.getById('p1')?.settings).not.toHaveProperty('defaultAgent')
    expect(service.getById('p1')?.settings.knowledgeBases).toEqual(['notes'])

    await service.update('p1', { name: 'No settings change' })
    expect(service.getById('p1')?.settings).toEqual({
      enabledTools: ['mcp:b'],
      knowledgeBases: ['notes'],
      tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] }
    })
  })

  it('PS-03b tool 只合并传入键，不清其他 settings', async () => {
    await service.update('p1', {
      tool: { envVars: [{ key: 'N', value: '2', sensitive: true }] }
    })
    expect(service.getById('p1')?.settings).toMatchObject({
      defaultAgent: 'coding',
      enabledTools: ['mcp:a'],
      tool: { envVars: [{ key: 'N', value: '2', sensitive: true }] }
    })
  })

  it('PS-03c no-op 更新不写 SQL、不改 updatedAt、不发事件（公开字段构造）', async () => {
    const before = service.getById('p1')!
    const result = await service.update('p1', {
      name: 'P1',
      systemPrompt: 'old',
      defaultAgent: 'coding',
      enabledTools: ['mcp:a'],
      knowledgeBases: ['kb1'],
      tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] }
    })
    expect(result).toEqual({ success: true, changed: false, project: before })
    expect(context.repository.update).not.toHaveBeenCalled()
    expect(service.getById('p1')?.updatedAt).toBe(before.updatedAt)
    expect(context.publish).not.toHaveBeenCalled()
  })

  it('PS-03e 公开 create/update 携带 settings 直接拒绝：零写入、零事件，随后合法操作成功', async () => {
    const before = service.getById('p1')!
    const payloads = [
      {},
      { defaultAgent: 'coding' },
      { enabledTools: ['mcp:a'] },
      { knowledgeBases: ['kb'] },
      { tool: { envVars: [] } }
    ]
    for (const settings of payloads) {
      await expect(
        service.create({ path: '/work/rejected', settings } as never),
        JSON.stringify(settings)
      ).rejects.toThrow('Project settings cannot be set directly')
      await expect(
        service.update('p1', { name: 'Rejected', settings } as never),
        JSON.stringify(settings)
      ).rejects.toThrow('Project settings cannot be set directly')
    }
    expect(context.repository.insert).not.toHaveBeenCalled()
    expect(context.repository.update).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()
    expect(service.findAll()).toHaveLength(1)
    expect(service.getById('p1')).toEqual(before)

    const created = await service.create({ path: '/work/legal', systemPrompt: 'ok' })
    expect(created.path).toBe('/work/legal')
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('PS-03d 归档/恢复真实换列表；已归档再归档是 no-op 且不改 archivedAt；活动项目传 false 是 no-op', async () => {
    const archived = await service.update('p1', { archived: true })
    expect(archived.changed).toBe(true)
    expect(archived.project?.archivedAt).toBeGreaterThan(0)
    expect(service.list().map((p) => p.id)).not.toContain('p1')
    expect(service.listArchived().map((p) => p.id)).toContain('p1')

    const again = await service.update('p1', { archived: true })
    expect(again).toMatchObject({ success: true, changed: false })
    expect(again.project?.archivedAt).toBe(archived.project?.archivedAt)
    expect(context.publish).toHaveBeenCalledTimes(1)

    const restored = await service.update('p1', { archived: false })
    expect(restored.project?.archivedAt).toBe(0)
    expect(service.list().map((p) => p.id)).toContain('p1')
    expect(service.listArchived().map((p) => p.id)).not.toContain('p1')

    const noop = await service.update('p1', { archived: false })
    expect(noop).toMatchObject({ success: true, changed: false })
    expect(context.publish).toHaveBeenCalledTimes(2)
  })

  it('PS-11 路径真实变化时在事件前更新 bot 工作目录；同路径会尝试同步，端口返回 true 才算修复并发事件', async () => {
    const events: string[] = []
    let synced = false
    context.ports.updateBotWorkingDirectory.mockImplementation((id, path) => {
      events.push(`bot:${id}:${path}`)
      return synced
    })
    context.ports.publish.mockImplementation(() => {
      events.push('publish')
    })

    await service.update('p1', { name: 'Renamed' })
    expect(context.ports.updateBotWorkingDirectory).not.toHaveBeenCalled()
    context.ports.publish.mockClear()
    events.length = 0

    // 同路径：端口报告无漂移（false）→ changed:false、0 事件
    const same = await service.update('p1', { path: '/work/p1' })
    expect(same.changed).toBe(false)
    expect(context.ports.publish).not.toHaveBeenCalled()
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/work/p1')
    context.ports.updateBotWorkingDirectory.mockClear()
    context.ports.publish.mockClear()
    events.length = 0

    // 同路径：端口报告已同步（true）→ changed:true、恰 1 次事件
    synced = true
    const repaired = await service.update('p1', { path: '/work/p1' })
    expect(repaired).toMatchObject({ success: true, changed: true })
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/work/p1')
    expect(context.ports.publish).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['bot:p1:/work/p1', 'publish'])
    context.ports.updateBotWorkingDirectory.mockClear()
    context.ports.publish.mockClear()
    events.length = 0
    synced = false

    await service.update('p1', { path: '/work/p1/' })
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/work/p1/')
    expect(events.at(-2)).toBe('bot:p1:/work/p1/')
    expect(events.at(-1)).toBe('publish')
  })
})

describe('ProjectService · 并发合并与时序', () => {
  it('PS-04 并发 settings 合并不丢键，第二笔读到第一笔提交后的状态', async () => {
    const context = makeMemoryContext([
      makeProject({
        id: 'p1',
        settings: { enabledTools: ['mcp:a'], tool: { envVars: [] } }
      })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const firstGate = deferred<void>()
    const originalUpdate = context.repository.update.getMockImplementation()!
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      if (fields.settings && 'knowledgeBases' in fields.settings) await firstGate.promise
      await originalUpdate(id, fields, updatedAt)
    })

    const first = service.update('p1', { knowledgeBases: ['kb'] })
    const second = service.update('p1', { enabledTools: ['mcp:b'] })

    // 第一笔未放行时第二笔不得读旧值并写回
    await vi.waitFor(() => expect(context.repository.update).toHaveBeenCalledTimes(1))
    const seenBefore = await pending(second)
    expect(seenBefore.settled).toBe(false)
    expect(context.repository.update).toHaveBeenCalledTimes(1)

    firstGate.resolve(undefined)
    await first
    await second

    expect(context.repository.update).toHaveBeenCalledTimes(2)
    expect(service.getById('p1')?.settings).toEqual({
      enabledTools: ['mcp:b'],
      knowledgeBases: ['kb'],
      tool: { envVars: [] }
    })
    expect(context.publish).toHaveBeenCalledTimes(2)
  })

  it('PS-05 写未提交时快照/SQL 仍旧、零事件；提交后快照先变，订阅者回调内可见新值，事件恰一次', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1', name: 'Old' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const gate = deferred<void>()
    const originalUpdate = context.repository.update.getMockImplementation()!
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      await gate.promise
      await originalUpdate(id, fields, updatedAt)
    })

    let subscriberSaw: string | undefined
    context.ports.publish.mockImplementation(() => {
      subscriberSaw = service.getById('p1')?.name
    })

    const call = service.update('p1', { name: 'New' })
    expect(await pending(call)).toEqual({ settled: false })
    expect(service.getById('p1')?.name).toBe('Old')
    expect(context.repository.rows.get('p1')?.name).toBe('Old')
    expect(context.publish).not.toHaveBeenCalled()

    gate.resolve(undefined)
    const result = await call
    expect(result.project?.name).toBe('New')
    expect(subscriberSaw).toBe('New')
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(service.getById('p1')?.name).toBe('New')
  })

  it('SET-03 并发 knowledgeBases update 与 removeEnabledTools：共享写队列不丢更新、只删精确条目', async () => {
    const context = makeMemoryContext([
      makeProject({
        id: 'p1',
        settings: {
          enabledTools: ['mcp:keep', 'mcp:gone', '-mcp:gone', 'mcp:gone-extra'],
          knowledgeBases: ['old'],
          tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] },
          defaultAgent: 'coding'
        }
      })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const gate = deferred<void>()
    const originalUpdate = context.repository.update.getMockImplementation()!
    let blocked = true
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      if (blocked && fields.settings && 'knowledgeBases' in fields.settings) {
        blocked = false
        await gate.promise
      }
      await originalUpdate(id, fields, updatedAt)
    })
    const published: string[] = []
    context.ports.publish.mockImplementation(() => {
      published.push(JSON.stringify(service.getById('p1')?.settings))
    })

    const first = service.update('p1', { knowledgeBases: ['new-kb'] })
    await vi.waitFor(() => expect(context.repository.update).toHaveBeenCalledTimes(1))
    const second = service.removeEnabledTools(['mcp:gone', '-mcp:gone'])
    expect(await pending(second)).toEqual({ settled: false })
    expect(context.repository.update).toHaveBeenCalledTimes(1)

    gate.resolve(undefined)
    await Promise.all([first, second])

    expect(service.getById('p1')?.settings).toEqual({
      enabledTools: ['mcp:keep', 'mcp:gone-extra'],
      knowledgeBases: ['new-kb'],
      tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] },
      defaultAgent: 'coding'
    })
    expect(context.repository.update).toHaveBeenCalledTimes(2)
    expect(context.publish).toHaveBeenCalledTimes(2)
    expect(published[0]).toContain('new-kb')
    expect(published[1]).toContain('new-kb')
    expect(published[1]).toContain('mcp:gone-extra')
  })

  it('SET-04 并发新增选项与移除扩展：保留并发新选项且移除旧条目；移除失败 0 事件、重试只补 1 次', async () => {
    const context = makeMemoryContext([
      makeProject({
        id: 'p1',
        settings: {
          enabledTools: ['mcp:gone', 'mcp:keep'],
          knowledgeBases: ['old']
        }
      })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const gate = deferred<void>()
    const originalUpdate = context.repository.update.getMockImplementation()!
    let blocked = true
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      if (blocked && fields.settings && 'knowledgeBases' in fields.settings) {
        blocked = false
        await gate.promise
      }
      await originalUpdate(id, fields, updatedAt)
    })

    const first = service.update('p1', {
      enabledTools: ['mcp:gone', 'mcp:keep', 'mcp:new'],
      knowledgeBases: ['new-kb']
    })
    await vi.waitFor(() => expect(context.repository.update).toHaveBeenCalledTimes(1))
    const second = service.removeEnabledTools(['mcp:gone'])
    expect(await pending(second)).toEqual({ settled: false })
    gate.resolve(undefined)
    await Promise.all([first, second])

    expect(service.getById('p1')?.settings).toEqual({
      enabledTools: ['mcp:keep', 'mcp:new'],
      knowledgeBases: ['new-kb']
    })
    expect(context.publish).toHaveBeenCalledTimes(2)

    // 移除失败：reject、0 事件、快照刷新后等于持久数据；重试成功后只补 1 次事件
    context.publish.mockClear()
    context.repository.update.mockRejectedValueOnce(new Error('remove failed'))
    await expect(service.removeEnabledTools(['mcp:keep'])).rejects.toThrow('remove failed')
    expect(context.publish).not.toHaveBeenCalled()
    expect(service.getById('p1')?.settings).toEqual({
      enabledTools: ['mcp:keep', 'mcp:new'],
      knowledgeBases: ['new-kb']
    })
    expect(context.repository.rows.get('p1')?.settings).toEqual(service.getById('p1')?.settings)

    await service.removeEnabledTools(['mcp:keep'])
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(service.getById('p1')?.settings).toEqual({
      enabledTools: ['mcp:new'],
      knowledgeBases: ['new-kb']
    })
  })

  it('SET-07 removeEnabledTools 无命中 / 非数组 / 空 entries：不写、updatedAt 不变、无事件', async () => {
    const context = makeMemoryContext([
      makeProject({ id: 'a', settings: { enabledTools: 'mcp:gone' as never }, updatedAt: 5 }),
      makeProject({ id: 'b', settings: { enabledTools: ['mcp:gone-extra'] }, updatedAt: 6 }),
      makeProject({ id: 'c', settings: {}, updatedAt: 7 })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    await service.removeEnabledTools([])
    await service.removeEnabledTools(['mcp:gone'])
    expect(context.repository.update).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()
    expect(service.getById('a')?.updatedAt).toBe(5)
    expect(service.getById('b')?.updatedAt).toBe(6)
    expect(service.getById('c')?.updatedAt).toBe(7)
  })

  it('PS-09 并发 ensureProject 同 ID 只插入一次且不产生主键冲突', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const gate = deferred<void>()
    const originalInsert = context.repository.insert.getMockImplementation()!
    context.repository.insert.mockImplementation(async (project) => {
      await gate.promise
      await originalInsert(project)
    })

    const first = service.ensureProject({ id: 'hidden', name: 'H', path: '/h' })
    const second = service.ensureProject({ id: 'hidden', name: 'H', path: '/h' })
    await vi.waitFor(() => expect(context.repository.insert).toHaveBeenCalledTimes(1))
    expect(await pending(second)).toEqual({ settled: false })
    expect(context.repository.insert).toHaveBeenCalledTimes(1)

    gate.resolve(undefined)
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(context.repository.insert).toHaveBeenCalledTimes(1)
    expect(context.repository.rows.size).toBe(1)
    expect(context.publish).not.toHaveBeenCalled()
  })
})

describe('ProjectService · 校验与失败矩阵', () => {
  it('PS-06 校验失败/不存在/写失败：零部分写入、零事件、快照一致且下一笔可成功', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1', name: 'Original', path: '/p1' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    context.ports.validateDefaultAgent.mockImplementationOnce(() => {
      throw new Error('bad default agent')
    })
    await expect(
      service.create({ path: '/new', name: 'N', enabledTools: ['mcp:a'], defaultAgent: 'bad' })
    ).rejects.toThrow('bad default agent')
    expect(context.repository.insert).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()

    context.ports.validateDefaultAgent.mockImplementationOnce(() => {
      throw new Error('bad default agent')
    })
    await expect(
      service.update('p1', { name: 'Renamed', path: '/moved', defaultAgent: 'bad' })
    ).rejects.toThrow('bad default agent')
    expect(context.repository.update).not.toHaveBeenCalled()
    expect(service.getById('p1')).toMatchObject({ name: 'Original', path: '/p1' })

    context.ports.validateFields.mockImplementationOnce(async () => {
      throw new Error('unsupported field')
    })
    await expect(service.create({ path: '/new' })).rejects.toThrow('unsupported field')
    await expect(service.update('p1', { name: 'x' })).resolves.toMatchObject({ success: true })
    expect(context.publish).toHaveBeenCalledTimes(1)

    await expect(service.update('missing', { name: 'x' })).resolves.toEqual({
      success: false,
      changed: false
    })
    expect(context.publish).toHaveBeenCalledTimes(1)

    const insertFailure = new Error('insert failed')
    context.repository.insert.mockRejectedValueOnce(insertFailure)
    await expect(service.create({ path: '/fail' })).rejects.toBe(insertFailure)
    expect(service.findAll()).toHaveLength(1)
    expect(context.publish).toHaveBeenCalledTimes(1)

    const updateFailure = new Error('update failed')
    context.repository.update.mockRejectedValueOnce(updateFailure)
    await expect(service.update('p1', { name: 'Broken' })).rejects.toBe(updateFailure)
    expect(service.getById('p1')?.name).toBe('x')
    expect(context.publish).toHaveBeenCalledTimes(1)

    const createRecovered = await service.create({ path: '/recovered' })
    expect(createRecovered.path).toBe('/recovered')
    expect(context.publish).toHaveBeenCalledTimes(2)
  })

  it('PS-06b 公开 create/update 携带 settings 直接拒绝（零写入/零事件）；settings 校验走内部 ensureProject', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    context.ports.validateDefaultAgent.mockImplementation((value) => {
      if (value !== 'ok') throw new Error('bad nested default agent')
    })

    await expect(
      service.create({ path: '/a', settings: { defaultAgent: 'bad' } } as never)
    ).rejects.toThrow('Project settings cannot be set directly')
    await expect(
      service.update('missing', { settings: { defaultAgent: 'bad' } } as never)
    ).rejects.toThrow('Project settings cannot be set directly')
    expect(context.repository.insert).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()

    await expect(
      service.ensureProject({
        id: 'internal',
        path: '/internal',
        settings: { defaultAgent: 'bad' }
      })
    ).rejects.toThrow('bad nested default agent')
    expect(context.repository.insert).not.toHaveBeenCalled()

    const seeded = await service.ensureProject({
      id: 'internal',
      path: '/internal',
      settings: {
        defaultAgent: 'ok',
        knowledgeBases: ['kb'],
        tool: { envVars: [] }
      }
    })
    expect(seeded.settings).toEqual({
      defaultAgent: 'ok',
      knowledgeBases: ['kb'],
      tool: { envVars: [] }
    })
    expect(context.publish).not.toHaveBeenCalled()

    // ensureProject 不覆盖已存在行的 settings
    const reconciled = await service.ensureProject({
      id: 'internal',
      path: '/internal-moved',
      settings: { defaultAgent: 'changed', knowledgeBases: ['other'] }
    })
    expect(reconciled.settings).toEqual({
      defaultAgent: 'ok',
      knowledgeBases: ['kb'],
      tool: { envVars: [] }
    })
    expect(reconciled.path).toBe('/internal-moved')
    expect(context.publish).not.toHaveBeenCalled()

    await expect(
      service.create({ path: '/a', knowledgeBases: ['kb'], tool: { envVars: [] } })
    ).resolves.toMatchObject({
      settings: { knowledgeBases: ['kb'], tool: { envVars: [] } }
    })
    expect(context.ports.validateFields).toHaveBeenCalledWith(
      expect.objectContaining({ knowledgeBases: ['kb'], path: '/a' })
    )
  })
})

describe('ProjectService · updateMany 与 ensureProject', () => {
  it('PS-08 updateMany 全批完成后一次事件，回调内见全部新值；全 no-op 零事件；中途失败零成功事件', async () => {
    const context = makeMemoryContext([
      makeProject({
        id: 'a',
        name: 'A',
        settings: { enabledTools: ['mcp:x'], knowledgeBases: ['kb'] }
      }),
      makeProject({ id: 'b', name: 'B', settings: { enabledTools: ['mcp:y'] } })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    let snapshotInPublish: string[] = []
    context.ports.publish.mockImplementation(() => {
      snapshotInPublish = service.findAll().map((p) => p.name)
    })

    const gate = deferred<void>()
    const originalUpdate = context.repository.update.getMockImplementation()!
    let calls = 0
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      calls++
      if (calls === 2) await gate.promise
      await originalUpdate(id, fields, updatedAt)
    })

    const batch = service.updateMany([
      { id: 'a', params: { name: 'A2' } },
      { id: 'b', params: { name: 'B2' } }
    ])
    await vi.waitFor(() => expect(context.repository.update).toHaveBeenCalledTimes(2))
    expect(context.publish).not.toHaveBeenCalled()
    gate.resolve(undefined)
    await batch
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(snapshotInPublish).toEqual(['A2', 'B2'])

    await service.updateMany([{ id: 'a', params: { name: 'A2' } }])
    expect(context.repository.update).toHaveBeenCalledTimes(2)
    expect(context.publish).toHaveBeenCalledTimes(1)

    // 公开 settings 不允许直接传入
    await expect(
      service.updateMany([{ id: 'a', params: { settings: {} } as never }])
    ).rejects.toThrow('Project settings cannot be set directly')
    expect(context.publish).toHaveBeenCalledTimes(1)

    await expect(
      service.updateMany([
        { id: 'a', params: { name: 'A3' } },
        { id: 'missing', params: { name: 'X' } }
      ])
    ).rejects.toThrow('Project not found: missing')
    expect(context.publish).toHaveBeenCalledTimes(1)
    // 先算完全部更新再写：missing 在准备阶段就失败，不会半提交
    expect(service.getById('a')?.name).toBe('A2')
    expect(service.getById('missing')).toBeUndefined()
  })

  it('SET-05（无 updateMany fallback）第二条失败：已提交第一条保留、明确 reject、0 事件、刷新后快照与存储一致', async () => {
    const context = makeMemoryContext([
      makeProject({ id: 'a', name: 'A' }),
      makeProject({ id: 'b', name: 'B' })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    const originalUpdate = context.repository.update.getMockImplementation()!
    let calls = 0
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      calls++
      if (calls === 2) throw new Error('second update failed')
      await originalUpdate(id, fields, updatedAt)
    })

    await expect(
      service.updateMany([
        { id: 'a', params: { name: 'A2' } },
        { id: 'b', params: { name: 'B2' } }
      ])
    ).rejects.toThrow('second update failed')
    expect(context.publish).not.toHaveBeenCalled()
    // 第一条已提交、第二条未提交：刷新后快照必须与持久存储一致（明确半更新，而非静默不一致）
    expect(context.repository.rows.get('a')?.name).toBe('A2')
    expect(context.repository.rows.get('b')?.name).toBe('B')
    expect(service.getById('a')?.name).toBe('A2')
    expect(service.getById('b')?.name).toBe('B')

    // 修复后重试同参成功，恰发一次事件，回调内见两行新值
    context.repository.update.mockImplementation(originalUpdate)
    let inPublish: string[] = []
    context.ports.publish.mockImplementation(() => {
      inPublish = service.findAll().map((p) => p.name)
    })
    await service.updateMany([
      { id: 'a', params: { name: 'A2' } },
      { id: 'b', params: { name: 'B2' } }
    ])
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(inPublish).toEqual(['A2', 'B2'])
    expect(service.getById('b')?.name).toBe('B2')
  })

  it('SET-05（带 updateMany，批量原子失败）整批不生效、0 事件，重试后恰一次事件', async () => {
    const context = makeMemoryContext([
      makeProject({ id: 'a', name: 'A' }),
      makeProject({ id: 'b', name: 'B' })
    ])
    const base = context.repository
    const updates = vi.fn<
      (batch: readonly { id: string; fields: Record<string, unknown> }[]) => Promise<void>
    >(async () => {
      throw new Error('batch rejected')
    })
    const repository = {
      ...base,
      updateMany: updates
    } as typeof base
    const service = new ProjectService(repository, context.ports)
    await service.init()
    await expect(
      service.updateMany([
        { id: 'a', params: { name: 'A2' } },
        { id: 'b', params: { name: 'B2' } }
      ])
    ).rejects.toThrow('batch rejected')
    expect(context.publish).not.toHaveBeenCalled()
    expect(service.getById('a')?.name).toBe('A')
    expect(service.getById('b')?.name).toBe('B')

    updates.mockImplementation(async (batch) => {
      for (const entry of batch) {
        const row = base.rows.get(entry.id)
        if (row) base.rows.set(entry.id, { ...row, ...entry.fields } as never)
      }
    })
    await service.updateMany([
      { id: 'a', params: { name: 'A2' } },
      { id: 'b', params: { name: 'B2' } }
    ])
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(service.getById('a')?.name).toBe('A2')
    expect(service.getById('b')?.name).toBe('B2')
  })

  it('PS-09b ensureProject 缺失按指定 ID/createdAt 创建；一致行零写；漂移只修声明字段，保留未声明内容；不发事件', async () => {
    const context = makeMemoryContext([
      makeProject({
        id: 'hidden',
        name: 'Old Name',
        path: '/old',
        systemPrompt: 'custom prompt',
        settings: { enabledTools: ['mcp:keep'] },
        archivedAt: 99,
        createdAt: 42
      })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    const created = await service.ensureProject({
      id: 'fresh',
      name: 'Fresh',
      path: '/fresh',
      createdAt: 7
    })
    expect(created).toMatchObject({
      id: 'fresh',
      name: 'Fresh',
      path: '/fresh',
      systemPrompt: '',
      settings: {},
      archivedAt: 0,
      createdAt: 7,
      updatedAt: expect.any(Number)
    })
    expect(created.updatedAt).toBeGreaterThan(7)
    expect(context.publish).not.toHaveBeenCalled()

    // 一致行：零写
    const unchanged = await service.ensureProject({ id: 'fresh', name: 'Fresh', path: '/fresh' })
    expect(unchanged.updatedAt).toBe(created.updatedAt)
    expect(context.repository.update).not.toHaveBeenCalled()

    // 漂移：只修 name / path
    const healed = await service.ensureProject({
      id: 'hidden',
      name: 'New Name',
      path: '/new'
    })
    expect(healed).toMatchObject({
      id: 'hidden',
      name: 'New Name',
      path: '/new',
      systemPrompt: 'custom prompt',
      settings: { enabledTools: ['mcp:keep'] },
      archivedAt: 99,
      createdAt: 42
    })
    expect(context.repository.update).toHaveBeenCalledTimes(1)
    expect(context.repository.update.mock.calls[0][1]).toEqual({
      name: 'New Name',
      path: '/new'
    })
    expect(context.publish).not.toHaveBeenCalled()
  })

  it('PS-10 隐藏 ensure 与普通 ensure 创建都零 project.changed；getById/findAll 可见但 list/listArchived 不可见', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    await service.ensureProject({ id: KNOWLEDGE_PROJECT_ID, name: '知识库', path: '/kb' })
    expect(service.getById(KNOWLEDGE_PROJECT_ID)?.id).toBe(KNOWLEDGE_PROJECT_ID)
    expect(service.findAll().map((p) => p.id)).toContain(KNOWLEDGE_PROJECT_ID)
    expect(service.list().map((p) => p.id)).not.toContain(KNOWLEDGE_PROJECT_ID)
    expect(service.listArchived().map((p) => p.id)).not.toContain(KNOWLEDGE_PROJECT_ID)
    expect(context.publish).not.toHaveBeenCalled()
  })
})

describe('ProjectService · delete 生命周期', () => {
  interface Member {
    id: string
    parentId: string | null
  }

  function fixture(): {
    context: ReturnType<typeof makeMemoryContext>
    service: ProjectService
    members: Member[]
    calls: Array<{ id: string; scope: { projectId: string } }>
  } {
    const context = makeMemoryContext([
      makeProject({ id: 'p1' }),
      makeProject({ id: 'p2' }),
      makeProject({ id: 'archived', archivedAt: 5 })
    ])
    const service = new ProjectService(context.repository, context.ports)
    const members: Member[] = []
    const calls: Array<{ id: string; scope: { projectId: string } }> = []
    const live = (): Member[] => members.slice()
    context.ports.sessions.listMembers.mockImplementation(async (projectId) => {
      if (projectId !== 'p1') return []
      return live().map((member) => ({ ...member }))
    })
    const removeTree = (rootId: string): void => {
      const doomed = new Set([rootId])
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
      for (let index = members.length - 1; index >= 0; index--) {
        if (doomed.has(members[index].id)) members.splice(index, 1)
      }
    }
    context.ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      calls.push({ id, scope })
      removeTree(id)
    })
    return { context, service, members, calls }
  }

  it('DEL-01 只按 listMembers 取成员并选择根：跳过成员内的子会话，顺序 r1,r2,stray；每次传项目 scope；不删其他项目', async () => {
    const { context, service, members, calls } = fixture()
    await service.init()
    members.push(
      { id: 'r1', parentId: null },
      { id: 'c1', parentId: 'r1' },
      { id: 'r2', parentId: null },
      { id: 'stray', parentId: 'elsewhere' }
    )
    let inPublish: boolean | undefined
    context.ports.publish.mockImplementation(() => {
      inPublish = service.getById('p1') !== undefined
    })

    await service.delete('p1')

    expect(context.ports.sessions.listMembers).toHaveBeenCalledWith('p1')
    expect(calls).toEqual([
      { id: 'r1', scope: { projectId: 'p1' } },
      { id: 'r2', scope: { projectId: 'p1' } },
      { id: 'stray', scope: { projectId: 'p1' } }
    ])
    expect(context.repository.deleteById).toHaveBeenCalledWith('p1')
    expect(service.getById('p1')).toBeUndefined()
    expect(service.getById('p2')).toBeDefined()
    expect(service.getById('archived')).toBeDefined()
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(inPublish).toBe(false)
  })

  it('DEL-02 根会话逐个 await；项目 SQL 删除在全部清理之后；无成员项目照删；不存在项目幂等零事件', async () => {
    const { context, service, members } = fixture()
    await service.init()
    members.push({ id: 'r1', parentId: null }, { id: 'r2', parentId: null })
    const events: string[] = []
    const firstGate = deferred<void>()
    const originalDeleteSession = context.ports.sessions.deleteSession.getMockImplementation()!
    context.ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      events.push(`start:${id}`)
      if (id === 'r1') await firstGate.promise
      events.push(`done:${id}`)
      await originalDeleteSession(id, scope)
    })
    const originalDelete = context.repository.deleteById.getMockImplementation()!
    context.repository.deleteById.mockImplementation(async (id) => {
      events.push(`sql:${id}`)
      await originalDelete(id)
    })

    const call = service.delete('p1')
    await vi.waitFor(() => expect(events).toEqual(['start:r1']))
    expect(service.getById('p1')).toBeDefined()
    expect(context.publish).not.toHaveBeenCalled()
    expect(events).not.toContain('sql:p1')

    firstGate.resolve(undefined)
    await call
    expect(events).toEqual(['start:r1', 'done:r1', 'start:r2', 'done:r2', 'sql:p1'])
    expect(context.publish).toHaveBeenCalledTimes(1)

    // 无成员项目照删
    await service.delete('p2')
    expect(service.getById('p2')).toBeUndefined()
    expect(context.publish).toHaveBeenCalledTimes(2)

    // 不存在：幂等、零事件、不触 host
    context.ports.sessions.deleteSession.mockClear()
    context.ports.sessions.listMembers.mockClear()
    await service.delete('missing')
    expect(context.ports.sessions.listMembers).not.toHaveBeenCalled()
    expect(context.publish).toHaveBeenCalledTimes(2)

    // 不存在 id 也不调 bot 路径
    context.ports.updateBotWorkingDirectory.mockClear()
    await service.delete('missing')
    expect(context.ports.updateBotWorkingDirectory).not.toHaveBeenCalled()
  })

  it('DEL-02b 清理挂起期间新成员迟到：释放后重新列出并经生命周期清理新成员，累计恰好一次成功事件', async () => {
    const { context, service, members, calls } = fixture()
    await service.init()
    members.push({ id: 'r1', parentId: null }, { id: 'c1', parentId: 'r1' })
    const gate = deferred<void>()
    const originalDeleteSession = context.ports.sessions.deleteSession.getMockImplementation()!
    context.ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      if (id === 'r1') await gate.promise
      await originalDeleteSession(id, scope)
    })

    const deleting = service.delete('p1')
    await vi.waitFor(() =>
      expect(context.ports.sessions.deleteSession).toHaveBeenCalledWith('r1', {
        projectId: 'p1'
      })
    )
    // 宿主清理挂起时，独立连接插入的新成员（根）
    members.push({ id: 'late-root', parentId: null })
    expect(context.publish).not.toHaveBeenCalled()

    gate.resolve(undefined)
    await deleting

    expect(calls).toEqual([
      { id: 'r1', scope: { projectId: 'p1' } },
      { id: 'late-root', scope: { projectId: 'p1' } }
    ])
    expect(service.getById('p1')).toBeUndefined()
    expect(context.repository.deleteById).toHaveBeenCalledWith('p1')
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('DEL-02c 迟到成员是原根的 child：释放后随根级联或按当前列表清理，不留下孤立子会话', async () => {
    const { context, service, members, calls } = fixture()
    await service.init()
    members.push({ id: 'r1', parentId: null })
    const gate = deferred<void>()
    const originalDeleteSession = context.ports.sessions.deleteSession.getMockImplementation()!
    context.ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      if (id === 'r1') await gate.promise
      await originalDeleteSession(id, scope)
    })

    const deleting = service.delete('p1')
    await vi.waitFor(() =>
      expect(context.ports.sessions.deleteSession).toHaveBeenCalledWith('r1', {
        projectId: 'p1'
      })
    )
    members.push({ id: 'late-child', parentId: 'r1' })
    gate.resolve(undefined)
    await deleting

    expect(calls[0]).toEqual({ id: 'r1', scope: { projectId: 'p1' } })
    expect(calls.every((call) => call.scope.projectId === 'p1')).toBe(true)
    // 迟到 child 要么随根级联清理，要么作为孤立子会话被重新选根清理；绝不能残留
    expect(members).toEqual([])
    expect(service.getById('p1')).toBeUndefined()
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('DEL-02d 最终存储边界仍见到成员：拒绝并保留项目，0 事件', async () => {
    const { context, service, members } = fixture()
    await service.init()
    members.push({ id: 'stuck', parentId: null })
    // 宿主的 deleteSession 没有真正移除成员：服务反复重列后最终以 ProjectHasMembersError 拒绝
    context.ports.sessions.deleteSession.mockImplementation(async () => undefined)

    await expect(service.delete('p1')).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(service.getById('p1')).toBeDefined()
    expect(context.repository.deleteById).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()
    expect(members.map((member) => member.id)).toEqual(['stuck'])
  })

  it('DEL-03 根清理失败：后续根不开始、项目保留、零事件；重试按当前剩余成员重新选根，成功后只发一次事件', async () => {
    const { context, service, members, calls } = fixture()
    await service.init()
    members.push({ id: 'r1', parentId: null }, { id: 'r2', parentId: null })
    const originalDeleteSession = context.ports.sessions.deleteSession.getMockImplementation()!
    let failFirst = true
    context.ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      if (id === 'r1' && failFirst) {
        failFirst = false
        calls.push({ id, scope })
        throw new Error('runtime busy')
      }
      await originalDeleteSession(id, scope)
    })

    await expect(service.delete('p1')).rejects.toThrow('runtime busy')
    expect(calls).toEqual([{ id: 'r1', scope: { projectId: 'p1' } }])
    expect(service.getById('p1')).toBeDefined()
    expect(context.repository.deleteById).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()

    // 重试：r1 仍在（上次失败未清理）；重新按当前列表清理
    await service.delete('p1')
    expect(calls).toEqual([
      { id: 'r1', scope: { projectId: 'p1' } },
      { id: 'r1', scope: { projectId: 'p1' } },
      { id: 'r2', scope: { projectId: 'p1' } }
    ])
    expect(service.getById('p1')).toBeUndefined()
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('DEL-04 宿主清理全部成功但 repository 删除失败：项目保留、零事件；重试零成员也可删项目并成功一次', async () => {
    const { context, service, members } = fixture()
    await service.init()
    members.push({ id: 'r1', parentId: null })
    const deleteFailure = new Error('disk full')
    context.repository.deleteById.mockRejectedValueOnce(deleteFailure)

    await expect(service.delete('p1')).rejects.toBe(deleteFailure)
    expect(service.getById('p1')).toBeDefined()
    expect(context.repository.rows.has('p1')).toBe(true)
    expect(context.publish).not.toHaveBeenCalled()

    // 重试：宿主已无成员
    await service.delete('p1')
    expect(service.getById('p1')).toBeUndefined()
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('DEL-02b 事件回调内项目已从快照移除', async () => {
    const { context, service } = fixture()
    await service.init()
    let inPublish: boolean | undefined
    context.ports.publish.mockImplementation(() => {
      inPublish = service.getById('p1') !== undefined
    })
    await service.delete('p1')
    expect(inPublish).toBe(false)
  })

  it('ADM-SHARED-01 删除入口/清理挂起/最终边界/删后均拒绝 p1 准入；无关准入不受伤；失败 0 事件、重试恰 1 次且不泄漏', async () => {
    const { context, service, members } = fixture()
    await service.init()
    members.push({ id: 'r1', parentId: null })
    const gate = deferred<void>()
    let cleanupStarted = false
    let failFirst = true
    const originalDeleteSession = context.ports.sessions.deleteSession.getMockImplementation()!
    context.ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      if (cleanupStarted) return await originalDeleteSession(id, scope)
      cleanupStarted = true
      await gate.promise
      if (failFirst) {
        failFirst = false
        throw new Error('cleanup busy')
      }
      await originalDeleteSession(id, scope)
    })
    const deleteByIdStarted = deferred<void>()
    const deleteByIdGate = deferred<void>()
    let deleteByIdGated = false
    const originalDeleteById = context.repository.deleteById.getMockImplementation()!
    context.repository.deleteById.mockImplementation(async (id) => {
      if (!deleteByIdGated) {
        deleteByIdGated = true
        deleteByIdStarted.resolve()
        await deleteByIdGate.promise
      }
      await originalDeleteById(id)
    })

    // 探测用：成功时立刻释放，失败时返回错误（避免探测本身泄漏计数）
    const probe = (id: string): unknown => {
      try {
        const release = service.admitMembership([id])
        release()
        return undefined
      } catch (error) {
        return error
      }
    }

    // 删除入口：已准入的写让 delete 等 drain；等待期间冲突准入即被拒绝，无关准入正常
    const held = service.admitMembership(['p1'])
    const deleting = service.delete('p1')
    await vi.waitFor(() => expect(probe('p1')).toBeInstanceOf(ProjectMembershipBlockedError))
    expect(await pending(deleting)).toEqual({ settled: false })
    expect(context.ports.sessions.listMembers).not.toHaveBeenCalled()
    const unrelated = service.admitMembership(['p2', null])
    expect(() => unrelated()).not.toThrow()
    // 释放幂等：重复调用不泄漏
    expect(() => unrelated()).not.toThrow()
    held()

    // 清理挂起中：冲突准入仍被拒绝
    await vi.waitFor(() =>
      expect(context.ports.sessions.deleteSession).toHaveBeenCalledWith('r1', {
        projectId: 'p1'
      })
    )
    expect(() => service.admitMembership(['p1'])).toThrow(ProjectMembershipBlockedError)
    const duringCleanup = service.admitMembership(['p2'])
    duringCleanup()

    // 失败分支：项目保留、0 事件
    gate.resolve(undefined)
    await expect(deleting).rejects.toThrow('cleanup busy')
    expect(service.getById('p1')).toBeDefined()
    expect(context.repository.rows.has('p1')).toBe(true)
    expect(context.publish).not.toHaveBeenCalled()

    // 重试：清理挂起后通过与最终边界，最终边界上冲突准入也被拒绝
    const retry = service.delete('p1')
    await deleteByIdStarted.promise
    expect(() => service.admitMembership(['p1'])).toThrow(ProjectMembershipBlockedError)
    const duringFinal = service.admitMembership(['p2', null])
    duringFinal()
    deleteByIdGate.resolve(undefined)
    await retry
    expect(service.getById('p1')).toBeUndefined()
    expect(context.publish).toHaveBeenCalledTimes(1)

    // 删除成功后同一 service 仍阻止 p1；init()（p1 已不在库）不解除
    expect(probe('p1')).toBeInstanceOf(ProjectMembershipBlockedError)
    await service.init()
    expect(probe('p1')).toBeInstanceOf(ProjectMembershipBlockedError)

    // 已释放的准入计数归零：无关项目可继续准入并正常删除（若泄漏会在 drain 上挂住）
    const afterDelete = service.admitMembership(['p2'])
    afterDelete()
    afterDelete()
    await service.delete('p2')
    expect(service.getById('p2')).toBeUndefined()
    expect(context.publish).toHaveBeenCalledTimes(2)
  })
})

describe('ProjectService · 已知字段', () => {
  it('knownFields 默认包含桌面原有 name/systemPrompt/enabledTools/knowledgeBases；可被宿主端口覆盖', async () => {
    const context = makeMemoryContext()
    const service = new ProjectService(context.repository, {
      ...context.ports,
      knownFields: undefined
    })
    await service.init()
    expect(Object.keys(service.knownFields())).toEqual([
      'name',
      'systemPrompt',
      'enabledTools',
      'knowledgeBases'
    ])
    expect(service.knownFields().enabledTools.desc).toContain('-mcp:github')
  })
})

describe('ProjectService · bot 路径快照（SNAP）', () => {
  function makeSnapshots(initial = '/old'): Map<string, string> {
    return new Map([
      ['B', initial],
      ['C', initial]
    ])
  }

  function wireBotSnapshots(
    context: ReturnType<typeof makeMemoryContext>,
    snapshots: Map<string, string>
  ): void {
    context.ports.updateBotWorkingDirectory.mockImplementation(
      async (_projectId: string, path: string) => {
        snapshots.set('B', path)
        snapshots.set('C', path)
      }
    )
  }

  it('SNAP-01 项目路径 SQL 更新失败：不写 bot 快照、0 事件；随后删除成功且 bot 留在已提交旧路径', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1', path: '/old' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    const snapshots = makeSnapshots('/old')
    wireBotSnapshots(context, snapshots)
    const before = service.getById('p1')!
    const originalUpdate = context.repository.update.getMockImplementation()!
    let failPath = true
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      if (failPath && fields.path === '/new') {
        failPath = false
        throw new Error('update blocked')
      }
      await originalUpdate(id, fields, updatedAt)
    })

    await expect(service.update('p1', { path: '/new' })).rejects.toThrow('update blocked')
    expect(service.getById('p1')).toMatchObject({ path: '/old', updatedAt: before.updatedAt })
    expect(context.repository.rows.get('p1')).toMatchObject({
      path: '/old',
      updatedAt: before.updatedAt
    })
    expect(context.ports.updateBotWorkingDirectory).not.toHaveBeenCalled()
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(context.publish).not.toHaveBeenCalled()

    // 删除项目：先落到已提交旧路径，再删项目；bot 存活并继续使用旧路径快照
    await service.delete('p1')
    expect(service.getById('p1')).toBeUndefined()
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenLastCalledWith('p1', '/old')
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('SNAP-02 项目 SQL 成功但宿主快照挂起/拒绝：挂起期间公开快照仍旧且 0 事件；补偿成功回 /old、重试收敛 /new 并恰 1 次事件', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1', path: '/old' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    const snapshots = makeSnapshots('/old')
    const started = deferred<void>()
    const gate = deferred<void>()
    let failNew = true
    context.ports.updateBotWorkingDirectory.mockImplementation(
      async (_projectId: string, path: string) => {
        if (path === '/new' && failNew) {
          failNew = false
          started.resolve()
          await gate.promise
          throw new Error('bot snapshot write failed')
        }
        snapshots.set('B', path)
        snapshots.set('C', path)
      }
    )
    const before = service.getById('p1')!

    const updating = service.update('p1', { path: '/new' })
    await started.promise
    // 快照写挂起期间：公开快照仍是旧路径，promise 未结算，0 事件
    expect(await pending(updating)).toEqual({ settled: false })
    expect(service.getById('p1')).toMatchObject({ path: '/old', updatedAt: before.updatedAt })
    expect(service.list().find((project) => project.id === 'p1')?.path).toBe('/old')
    expect(context.publish).not.toHaveBeenCalled()

    gate.resolve(undefined)
    await expect(updating).rejects.toThrow('bot snapshot write failed')
    expect(service.getById('p1')).toMatchObject({ path: '/old', updatedAt: before.updatedAt })
    expect(context.repository.rows.get('p1')).toMatchObject({
      path: '/old',
      updatedAt: before.updatedAt
    })
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(context.publish).not.toHaveBeenCalled()
    // 宿主端口在失败时自行回滚快照；ProjectService 补偿成功不再二次调用 old path
    expect(context.ports.updateBotWorkingDirectory.mock.calls).toEqual([['p1', '/new']])

    await service.update('p1', { path: '/new' })
    expect(service.getById('p1')?.path).toBe('/new')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(1)

    await service.delete('p1')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(2)
  })

  it('SNAP-02b 补偿回滚也失败：抛 ProjectUpdateCommitError（含已提交路径/cause），项目快照为已提交新路径、bot 快照仍旧，删除前先同步再删', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1', path: '/old' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    const snapshots = makeSnapshots('/old')
    let compensationFailed = false
    const originalUpdate = context.repository.update.getMockImplementation()!
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      if (!compensationFailed && fields.path === '/old') {
        compensationFailed = true
        throw new Error('compensation failed')
      }
      await originalUpdate(id, fields, updatedAt)
    })
    context.ports.updateBotWorkingDirectory.mockImplementation(
      async (_projectId: string, path: string) => {
        if (path === '/new' && !compensationFailed) {
          throw new Error('original bot failure')
        }
        snapshots.set('B', path)
        snapshots.set('C', path)
      }
    )

    const failure: unknown = await service.update('p1', { path: '/new' }).catch((error) => error)
    expect(failure).toBeInstanceOf(ProjectUpdateCommitError)
    const commitError = failure as ProjectUpdateCommitError
    expect(commitError.projectId).toBe('p1')
    expect(commitError.committedPath).toBe('/new')
    expect((commitError.cause as Error).message).toBe('original bot failure')
    expect(commitError.message).toContain('/new')
    expect(commitError.message).toMatch(/commit/i)
    expect(commitError.message).toMatch(/recover/i)
    // 补偿失败：项目存储与公开项目快照为已提交 /new；bot 快照没有被写成未提交值（仍旧）
    expect(context.repository.rows.get('p1')?.path).toBe('/new')
    expect(service.getById('p1')?.path).toBe('/new')
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(context.publish).not.toHaveBeenCalled()

    // 删除前把 bot 快照落到已提交路径，删除后 bot 回退该路径
    await service.delete('p1')
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenLastCalledWith('p1', '/new')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('SNAP-03 批量 updateMany 任何条目带 path 参数在写入前拒绝：零 repository 写入、零 port 调用、零事件', async () => {
    const context = makeMemoryContext([
      makeProject({ id: 'a', path: '/old-a' }),
      makeProject({ id: 'b', path: '/old-b' })
    ])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    await expect(
      service.updateMany([
        { id: 'a', params: { path: '/new-a' } },
        { id: 'b', params: { path: '/new-b' } }
      ])
    ).rejects.toThrow('Batch project updates do not support path changes')
    expect(context.repository.update).not.toHaveBeenCalled()
    expect(context.repository.rows.get('a')?.path).toBe('/old-a')
    expect(context.repository.rows.get('b')?.path).toBe('/old-b')
    expect(service.getById('a')?.path).toBe('/old-a')
    expect(service.getById('b')?.path).toBe('/old-b')
    expect(context.ports.updateBotWorkingDirectory).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()

    // 混合批（无 path 条目在前、带 path 条目在后）也在任何写入前整批拒绝
    await expect(
      service.updateMany([
        { id: 'a', params: { name: 'A2' } },
        { id: 'b', params: { path: '/new-b' } }
      ])
    ).rejects.toThrow('Batch project updates do not support path changes')
    expect(context.repository.update).not.toHaveBeenCalled()
    expect(service.getById('a')?.name).toBe('a')
    expect(service.getById('b')?.path).toBe('/old-b')
    expect(context.ports.updateBotWorkingDirectory).not.toHaveBeenCalled()
    expect(context.publish).not.toHaveBeenCalled()
  })
})

describe('ProjectService · 目标存在性与成员准入来源（ADM-SHARED-02/03/04）', () => {
  const KNOWN_HIDDEN_IDS = [
    KNOWLEDGE_PROJECT_ID,
    KNOWLEDGE_USER_PROJECT_ID,
    KNOWLEDGE_BUILTIN_PROJECT_ID,
    REGISTRY_NOTE_PROJECT_IDS.bot,
    REGISTRY_NOTE_PROJECT_IDS.agent,
    REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
    REGISTRY_NOTE_PROJECT_IDS.policy,
    REGISTRY_NOTE_PROJECT_IDS.policyBuiltin,
    REGISTRY_NOTE_PROJECT_IDS.hook,
    REGISTRY_NOTE_PROJECT_IDS.hookBuiltin,
    SKILL_DEFAULT_PROJECT_ID,
    DAILY_PROJECT_ID,
    TRACKING_PROJECT_ID
  ]
  const LOOKALIKE_HIDDEN_IDS = [
    '__bots',
    '__knowledge__fake',
    '__KNOWLEDGE__',
    ' __knowledge__',
    '__knowledge__ ',
    '__daily',
    '__skills__x',
    '__skills:x',
    '__skills:__'
  ]

  function probe(
    service: ProjectService,
    targets: ReadonlyArray<string | null | undefined>,
    options?: {
      sources?: ReadonlyArray<string | null | undefined>
      trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
    }
  ): unknown {
    try {
      const release = service.admitMembership(targets, options)
      release()
      return undefined
    } catch (error) {
      return error
    }
  }

  it('ADM-SHARED-02 目标存在性矩阵：null 通过；无行 hidden 默认拒绝；trusted/ensure/删除后跨实例一致', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1' }), makeProject({ id: 'p2' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    // ① null / undefined / 空 / 真实项目通过
    for (const targets of [[null], [undefined], [], ['p1', null]]) {
      const release = service.admitMembership(targets as Array<string | null | undefined>)
      expect(() => release()).not.toThrow()
    }
    // ② 默认：已知 hidden 无项目行一律拒绝
    for (const id of KNOWN_HIDDEN_IDS) {
      expect(probe(service, [id]), id).toBeInstanceOf(ProjectMembershipBlockedError)
    }
    // ③ trustedVirtualCarriers 仅放行已知 hidden
    for (const id of KNOWN_HIDDEN_IDS) {
      expect(probe(service, [id], { trustedVirtualCarriers: [id] }), id).toBeUndefined()
    }
    // ④ 任意形似/非 hidden id 即使列入 trusted 也拒绝
    for (const id of LOOKALIKE_HIDDEN_IDS) {
      expect(probe(service, [id], { trustedVirtualCarriers: [id] }), id).toBeInstanceOf(
        ProjectMembershipBlockedError
      )
      expect(probe(service, ['p1'], { trustedVirtualCarriers: [id] }), id).toBeUndefined()
    }

    // ⑤ ensureProject 产生真实行后默认通过
    await service.ensureProject({ id: KNOWLEDGE_PROJECT_ID, path: '/kb' })
    expect(probe(service, [KNOWLEDGE_PROJECT_ID])).toBeUndefined()

    // ⑥ 删除后同一实例、init 后、新建同 repository 实例 init 后均拒绝旧 id
    await service.delete('p1')
    expect(service.getById('p1')).toBeUndefined()
    expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    await service.init()
    expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    const restarted = new ProjectService(context.repository, context.ports)
    await restarted.init()
    expect(probe(restarted, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    expect(probe(restarted, ['p2'])).toBeUndefined()
  })

  it('ADM-SHARED-03 来源/目的区分：删除中目标与来源 p1 都拒绝；legacy 孤儿来源可迁出；删后 p1 可作来源迁出', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1' }), makeProject({ id: 'p2' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    const held = service.admitMembership(['p1'])
    const deleting = service.delete('p1')
    await vi.waitFor(() =>
      expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    )
    expect(await pending(deleting)).toEqual({ settled: false })

    // 删除等待期间：目标 p1 拒绝
    expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    // 来源 p1 向 null/真实 p2 迁出也拒绝
    expect(probe(service, [null], { sources: ['p1'] })).toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    expect(probe(service, ['p2'], { sources: ['p1'] })).toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    // 来源是不存在的 legacy 旧 id：迁出到 null / 真实 p2 通过
    expect(probe(service, [null], { sources: ['gone'] })).toBeUndefined()
    expect(probe(service, ['p2'], { sources: ['gone'] })).toBeUndefined()

    held()
    await deleting
    expect(context.publish).toHaveBeenCalledTimes(1)

    // 删除完成后：p1 作目标仍拒绝，但作来源向 null/真实项目迁出通过
    expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    expect(probe(service, [null], { sources: ['p1'] })).toBeUndefined()
    expect(probe(service, ['p2'], { sources: ['p1'] })).toBeUndefined()
  })

  it('ADM-SHARED-04 隐藏载体信任矩阵：默认拒绝、trusted 只认已知 hidden、ensure 后默认通过', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()

    for (const id of [
      KNOWLEDGE_PROJECT_ID,
      REGISTRY_NOTE_PROJECT_IDS.bot,
      SKILL_DEFAULT_PROJECT_ID,
      DAILY_PROJECT_ID,
      TRACKING_PROJECT_ID
    ]) {
      expect(probe(service, [id]), id).toBeInstanceOf(ProjectMembershipBlockedError)
      expect(probe(service, [id], { trustedVirtualCarriers: [id] }), id).toBeUndefined()
    }
    for (const id of LOOKALIKE_HIDDEN_IDS) {
      expect(probe(service, [id], { trustedVirtualCarriers: [id] }), id).toBeInstanceOf(
        ProjectMembershipBlockedError
      )
    }
    // trusted 只放行列表里点名的已知 hidden；混入非 hidden 真实 id 也不能替代
    expect(
      probe(service, [KNOWLEDGE_PROJECT_ID], { trustedVirtualCarriers: ['p1'] })
    ).toBeInstanceOf(ProjectMembershipBlockedError)
    await service.ensureProject({ id: TRACKING_PROJECT_ID, path: '/tracking' })
    expect(probe(service, [TRACKING_PROJECT_ID])).toBeUndefined()
    // 公开 create 也不得靠隐藏前缀绕过（create 只使用普通 id）
    const created = await service.create({ path: '/public' })
    expect(probe(service, [created.id])).toBeUndefined()
  })
})

describe('ProjectService · 同路径修复与复合失败（SNAP-05 系列）', () => {
  function makeSnapshots(initial = '/old'): Map<string, string> {
    return new Map([
      ['B', initial],
      ['C', initial]
    ])
  }

  async function compoundFailureSetup(): Promise<{
    context: ReturnType<typeof makeMemoryContext>
    service: ProjectService
    snapshots: Map<string, string>
    controls: { botFails: boolean; compensationFails: boolean; syncFails: boolean }
  }> {
    const context = makeMemoryContext([makeProject({ id: 'p1', path: '/old' })])
    const service = new ProjectService(context.repository, context.ports)
    await service.init()
    const snapshots = makeSnapshots('/old')
    const controls = { botFails: true, compensationFails: true, syncFails: true }
    const originalUpdate = context.repository.update.getMockImplementation()!
    context.repository.update.mockImplementation(async (id, fields, updatedAt) => {
      if (controls.compensationFails && fields.path === '/old') {
        controls.compensationFails = false
        throw new Error('compensation failed')
      }
      await originalUpdate(id, fields, updatedAt)
    })
    context.ports.updateBotWorkingDirectory.mockImplementation(async (_id, path) => {
      if (path === '/new') {
        if (controls.botFails && controls.syncFails) {
          controls.botFails = false
          throw new Error('original bot failure')
        }
        if (controls.syncFails) throw new Error('bot sync still failing')
      }
      const changed = snapshots.get('B') !== path || snapshots.get('C') !== path
      snapshots.set('B', path)
      snapshots.set('C', path)
      return changed
    })
    return { context, service, snapshots, controls }
  }

  it('SNAP-05 复合失败后同路径重试真正同步 bot 快照：changed:true + 恰 1 事件；再同路径无变化 changed:false', async () => {
    const { context, service, snapshots, controls } = await compoundFailureSetup()

    const failure: unknown = await service.update('p1', { path: '/new' }).catch((error) => error)
    expect(failure).toBeInstanceOf(ProjectUpdateCommitError)
    const commitError = failure as ProjectUpdateCommitError
    expect(commitError.projectId).toBe('p1')
    expect(commitError.committedPath).toBe('/new')
    expect((commitError.cause as Error).message).toBe('original bot failure')
    expect(context.repository.rows.get('p1')?.path).toBe('/new')
    expect(service.getById('p1')?.path).toBe('/new')
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(context.publish).not.toHaveBeenCalled()

    // 撤掉注入后同路径重试：必须调用同步并修复
    controls.botFails = false
    controls.compensationFails = false
    controls.syncFails = false
    context.ports.updateBotWorkingDirectory.mockClear()
    const repaired = await service.update('p1', { path: '/new' })
    expect(repaired).toMatchObject({ success: true, changed: true })
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/new')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(service.getById('p1')?.path).toBe('/new')

    const noop = await service.update('p1', { path: '/new' })
    expect(noop).toMatchObject({ success: true, changed: false })
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/new')
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('SNAP-05b 同路径重试仍同步失败：继续抛 ProjectUpdateCommitError、不伪装成功、0 事件；清除后重试修复', async () => {
    const { context, service, snapshots, controls } = await compoundFailureSetup()
    await expect(service.update('p1', { path: '/new' })).rejects.toBeInstanceOf(
      ProjectUpdateCommitError
    )
    expect(context.publish).not.toHaveBeenCalled()

    const stillFailing: unknown = await service
      .update('p1', { path: '/new' })
      .catch((error) => error)
    expect(stillFailing).toBeInstanceOf(ProjectUpdateCommitError)
    expect((stillFailing as ProjectUpdateCommitError).projectId).toBe('p1')
    expect((stillFailing as ProjectUpdateCommitError).committedPath).toBe('/new')
    expect(((stillFailing as ProjectUpdateCommitError).cause as Error).message).toBe(
      'bot sync still failing'
    )
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(context.publish).not.toHaveBeenCalled()

    controls.syncFails = false
    controls.botFails = false
    const repaired = await service.update('p1', { path: '/new' })
    expect(repaired).toMatchObject({ success: true, changed: true })
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(1)
  })

  it('SNAP-05c 跨 ProjectService 实例重启收敛：新实例 init 后同路径重试修复、恰 1 事件；删除前仍同步', async () => {
    const { context, service, snapshots, controls } = await compoundFailureSetup()
    await expect(service.update('p1', { path: '/new' })).rejects.toBeInstanceOf(
      ProjectUpdateCommitError
    )
    controls.botFails = false
    controls.compensationFails = false
    controls.syncFails = false
    context.publish.mockClear()
    context.ports.updateBotWorkingDirectory.mockClear()

    const restarted = new ProjectService(context.repository, context.ports)
    await restarted.init()
    expect(restarted.getById('p1')?.path).toBe('/new')
    const repaired = await restarted.update('p1', { path: '/new' })
    expect(repaired).toMatchObject({ success: true, changed: true })
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/new')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(1)

    context.ports.updateBotWorkingDirectory.mockClear()
    await restarted.delete('p1')
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/new')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(2)
    expect(restarted.getById('p1')).toBeUndefined()
  })

  it('SNAP-05d 复合失败后删除前同步失败保留项目 0 事件；恢复后删除先同步再删、恰 1 事件', async () => {
    const { context, service, snapshots, controls } = await compoundFailureSetup()
    await expect(service.update('p1', { path: '/new' })).rejects.toBeInstanceOf(
      ProjectUpdateCommitError
    )
    expect(context.publish).not.toHaveBeenCalled()
    controls.botFails = false
    controls.compensationFails = false
    // 快照同步仍失败
    controls.syncFails = true

    await expect(service.delete('p1')).rejects.toThrow('bot sync still failing')
    expect(service.getById('p1')?.path).toBe('/new')
    expect(context.repository.rows.has('p1')).toBe(true)
    expect(context.publish).not.toHaveBeenCalled()
    expect([...snapshots.values()]).toEqual(['/old', '/old'])

    controls.syncFails = false
    context.ports.updateBotWorkingDirectory.mockClear()
    await service.delete('p1')
    expect(context.ports.updateBotWorkingDirectory).toHaveBeenCalledWith('p1', '/new')
    expect([...snapshots.values()]).toEqual(['/new', '/new'])
    expect(context.publish).toHaveBeenCalledTimes(1)
    expect(service.getById('p1')).toBeUndefined()
  })
})

describe('ProjectService · 未 ready fail-closed 与空目标（ADM-SHARED-05）', () => {
  function probe(
    service: ProjectService,
    targets: ReadonlyArray<string | null | undefined>,
    options?: {
      sources?: ReadonlyArray<string | null | undefined>
      trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
    }
  ): unknown {
    try {
      const release = service.admitMembership(targets, options)
      release()
      return undefined
    } catch (error) {
      return error
    }
  }

  it('ADM-SHARED-05 未 ready 时非 null 目标 fail-closed，null 不需 ready；空白目标拒绝；无关 refresh 失败后仍拒绝', async () => {
    const context = makeMemoryContext([makeProject({ id: 'p1' }), makeProject({ id: 'q' })])
    const service = new ProjectService(context.repository, context.ports)

    // init 前（ready=false）：null/undefined 目标无需 ready；非 null 目标 fail-closed
    expect(probe(service, [null])).toBeUndefined()
    expect(probe(service, [undefined])).toBeUndefined()
    expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    // 空字符串 / 纯空白永远拒绝（ready 与否都不得落空 projectId）
    for (const bad of ['', ' ', '   ', '\t\n']) {
      expect(probe(service, [bad]), JSON.stringify(bad)).toBeInstanceOf(
        ProjectMembershipBlockedError
      )
    }

    await service.init()
    expect(probe(service, ['p1'])).toBeUndefined()
    for (const bad of ['', ' ', '   ']) {
      expect(probe(service, [bad]), JSON.stringify(bad)).toBeInstanceOf(
        ProjectMembershipBlockedError
      )
    }

    // 模拟一次无关 project.update(Q) 后 refresh/init 失败：service 进入不 ready 且不重启
    context.repository.findAll.mockRejectedValueOnce(new Error('refresh failed'))
    await expect(service.update('q', { name: 'Q2' })).rejects.toThrow('refresh failed')
    expect(probe(service, ['p1'])).toBeInstanceOf(ProjectMembershipBlockedError)
    expect(probe(service, [null])).toBeUndefined()
    expect(probe(service, [undefined])).toBeUndefined()
    expect(probe(service, [''])).toBeInstanceOf(ProjectMembershipBlockedError)
  })
})
