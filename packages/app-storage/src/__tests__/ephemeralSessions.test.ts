import { describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  EphemeralSessionStore,
  ephemeralStorageView,
  retainedStorageView
} from '../ephemeralSessions'

describe('EphemeralSessionStore 与 retained storage 视图', () => {
  it('EPH-01 行/存储/retired 三集合职责独立，has 只看 rows，clearRowsForTests 清 rows 与 retired', () => {
    const store = new EphemeralSessionStore<{ id: string }>()
    store.rows.set('r1', { id: 'r1' })
    store.rows.set('r2', { id: 'r2' })
    store.storages.set('s1', new MemoryStorage())
    store.storages.set('r1', new MemoryStorage())
    store.retired.add('ret1')

    expect(store.has('r1')).toBe(true)
    expect(store.has('s1')).toBe(false)
    expect(store.has('ret1')).toBe(false)
    expect(store.has('missing')).toBe(false)
    expect(store.retired.has('ret1')).toBe(true)

    store.rows.delete('r1')
    expect(store.has('r1')).toBe(false)
    expect(store.storages.has('r1')).toBe(true)

    store.clearRowsForTests()
    expect(store.rows.size).toBe(0)
    expect(store.retired.size).toBe(0)
  })

  it('EPH-02 retainedStorageView 的 close 是空操作、底层 MemoryStorage 不关闭，其它方法绑定原 receiver', async () => {
    const mem = new MemoryStorage()
    const closeSpy = vi.spyOn(mem, 'close')
    const convSpy = vi.spyOn(mem, 'conversation')
    const view = retainedStorageView(mem)

    expect(view).not.toBe(mem)
    await view.close(BACKGROUND_CONTEXT)
    expect(closeSpy).not.toHaveBeenCalled()

    await view.conversation(1 as never, BACKGROUND_CONTEXT)
    expect(convSpy).toHaveBeenCalledTimes(1)
    expect(convSpy.mock.contexts[0]).toBe(mem)

    // close 后底层 MemoryStorage 仍可写/发 id（assertOpen 通过）
    const id1 = await view.mintId()
    const id2 = await view.mintId()
    expect(id1).not.toBe(id2)
  })

  it('EPH-03 ephemeralStorageView 同会话复用同一 MemoryStorage、跨会话隔离且 close 不摘除', async () => {
    const store = new EphemeralSessionStore<unknown>()
    const v1 = ephemeralStorageView(store, 's1')
    const v2 = ephemeralStorageView(store, 's1')
    const v3 = ephemeralStorageView(store, 's2')

    expect(v1).not.toBe(v2)
    expect(v1).not.toBe(v3)
    expect(store.storages.size).toBe(2)
    expect(store.storages.get('s1')).toBeDefined()
    expect(store.storages.get('s2')).toBeDefined()
    expect(store.storages.get('s1')).not.toBe(store.storages.get('s2'))

    const sharedMem = store.storages.get('s1')!
    const [a, b] = await Promise.all([v1.mintId(), v2.mintId()])
    expect(a).not.toBe(b)

    await v1.close(BACKGROUND_CONTEXT)
    expect(store.storages.get('s1')).toBe(sharedMem)
    const v1Again = ephemeralStorageView(store, 's1')
    const c = await v1Again.mintId()
    expect([a, b]).not.toContain(c)
  })
})
