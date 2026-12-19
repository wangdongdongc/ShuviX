/**
 * projectHandlers —— IPC 只委托共享 projectService。
 * 成员根删除、项目行删除与 project.changed 都属于 service，不在 handler 里再做第二遍。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>()
}))

const fake = vi.hoisted(() => ({
  list: vi.fn(),
  listArchived: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  agentOptions: vi.fn(),
  knownFields: vi.fn(),
  sessionDelete: vi.fn(),
  publish: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      state.handlers.set(channel, fn)
    }
  }
}))
vi.mock('../../services/projectService', () => ({
  projectService: {
    list: fake.list,
    listArchived: fake.listArchived,
    getById: fake.getById,
    create: fake.create,
    update: fake.update,
    delete: fake.delete,
    agentOptions: fake.agentOptions,
    knownFields: fake.knownFields
  }
}))
vi.mock('../../services/sessionService', () => ({
  sessionService: { delete: fake.sessionDelete }
}))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: fake.publish } }))

import { registerProjectHandlers } from '../projectHandlers'
import { attachIpcAdapter } from '../ipcAdapter'

const IPC_EVENT = { sender: { id: 1 } }
const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = state.handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn(IPC_EVENT, ...args))
}

registerProjectHandlers()
attachIpcAdapter()

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset()
})

describe('projectHandlers · 同步读取与异步写入委托', () => {
  it('list / listArchived / getById 直接回共享快照，未知项目回 null', async () => {
    const active = [{ id: 'p1' }]
    const archived = [{ id: 'p2' }]
    fake.list.mockReturnValue(active)
    fake.listArchived.mockReturnValue(archived)
    fake.getById.mockImplementation((id: string) => (id === 'p1' ? active[0] : undefined))

    await expect(invoke('project:list')).resolves.toBe(active)
    await expect(invoke('project:listArchived')).resolves.toBe(archived)
    await expect(invoke('project:getById', 'p1')).resolves.toBe(active[0])
    await expect(invoke('project:getById', 'missing')).resolves.toBeNull()
  })

  it('create await service 并原样返回新项目；service 拒绝原样传播', async () => {
    const created = { id: 'p1', path: '/p1' }
    const params = { path: '/p1', enabledTools: ['mcp:x'] }
    fake.create.mockResolvedValue(created)

    await expect(invoke('project:create', params)).resolves.toBe(created)
    expect(fake.create).toHaveBeenCalledWith(params)

    const failure = new Error('create failed')
    fake.create.mockRejectedValueOnce(failure)
    await expect(invoke('project:create', params)).rejects.toBe(failure)
  })

  it('update await service，success=false 不伪成功；service 拒绝原样传播', async () => {
    fake.update.mockResolvedValueOnce({ success: true, changed: true, project: { id: 'p1' } })
    await expect(invoke('project:update', { id: 'p1', name: 'new' })).resolves.toEqual({
      success: true
    })
    expect(fake.update).toHaveBeenCalledWith('p1', { id: 'p1', name: 'new' })

    fake.update.mockResolvedValueOnce({ success: false, changed: false })
    await expect(invoke('project:update', { id: 'missing', name: 'new' })).resolves.toEqual({
      success: false
    })

    const failure = new Error('update failed')
    fake.update.mockRejectedValueOnce(failure)
    await expect(invoke('project:update', { id: 'p1', archived: true })).rejects.toBe(failure)
  })

  it('SET-01 公开 settings 载荷不被 handler 剥离：以原样交给 service 并传播拒绝，不广播', async () => {
    const rejection = new Error('Project settings cannot be set directly')
    fake.create.mockRejectedValueOnce(rejection)
    fake.update.mockRejectedValueOnce(rejection)

    const createParams = { path: '/p1', settings: { defaultAgent: 'work' } }
    await expect(invoke('project:create', createParams)).rejects.toBe(rejection)
    expect(fake.create).toHaveBeenCalledWith(createParams)

    const updateParams = { id: 'p1', settings: { enabledTools: ['bash'] } }
    await expect(invoke('project:update', updateParams)).rejects.toBe(rejection)
    expect(fake.update).toHaveBeenCalledWith('p1', updateParams)
    expect(fake.publish).not.toHaveBeenCalled()
  })
})

describe('PH-1 project:delete · handler 没有第二套清理与广播', () => {
  it('等待共享 delete 完成后才回 success；不直接删会话，也不直接广播', async () => {
    let finish!: () => void
    fake.delete.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    let settled = false
    const pending = invoke('project:delete', { id: 'p1' }).then((result) => {
      settled = true
      return result
    })

    await vi.waitFor(() => expect(fake.delete).toHaveBeenCalledWith('p1'))
    expect(settled).toBe(false)
    finish()
    await expect(pending).resolves.toEqual({ success: true })
    expect(fake.sessionDelete).not.toHaveBeenCalled()
    expect(fake.publish).not.toHaveBeenCalled()
  })

  it('共享 delete 失败原样拒绝，不补删、不广播、不回伪成功', async () => {
    const failure = new Error('locked')
    fake.delete.mockRejectedValue(failure)

    await expect(invoke('project:delete', { id: 'p1' })).rejects.toBe(failure)
    expect(fake.delete).toHaveBeenCalledWith('p1')
    expect(fake.sessionDelete).not.toHaveBeenCalled()
    expect(fake.publish).not.toHaveBeenCalled()
  })
})
