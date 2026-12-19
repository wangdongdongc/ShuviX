import { describe, expect, it, vi, type Mock } from 'vitest'
import { SettingsStore, type SettingsValues } from '../settings'

interface MockRepository {
  durable: Map<string, string>
  findAll: Mock<() => Promise<SettingsValues>>
  upsert: Mock<(key: string, value: string) => Promise<void>>
  remove: Mock<(key: string) => Promise<void>>
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function makeRepository(initial: SettingsValues = {}): MockRepository {
  const durable = new Map(Object.entries(initial))
  return {
    durable,
    findAll: vi.fn(async () => Object.fromEntries(durable)),
    upsert: vi.fn(async (key: string, value: string) => {
      durable.set(key, value)
    }),
    remove: vi.fn(async (key: string) => {
      durable.delete(key)
    })
  }
}

describe('SettingsStore · 快照与默认值', () => {
  it('SS-1 init 加载持久快照；持久值与空串都覆盖默认值', async () => {
    const repository = makeRepository({ 'general.language': '', 'general.theme': 'dark' })
    const store = new SettingsStore(repository, {
      'general.language': 'zh',
      'general.theme': 'system',
      'general.fontSize': '14'
    })

    await store.init()

    expect(repository.findAll).toHaveBeenCalledTimes(1)
    const expected = {
      'general.language': '',
      'general.theme': 'dark',
      'general.fontSize': '14'
    }
    expect(store.get('general.language')).toBe('')
    expect(store.get('general.theme')).toBe('dark')
    expect(store.get('general.fontSize')).toBe('14')
    expect(store.getOptimistic('general.language')).toBe('')
    expect(store.getOptimistic('general.theme')).toBe('dark')
    expect(store.getOptimistic('general.fontSize')).toBe('14')
    expect(store.getAll()).toEqual(expected)
    expect(store.getAllOptimistic()).toEqual(expected)
  })

  it('SS-2 prime 替换完整快照，不把上一批键混入新快照', () => {
    const store = new SettingsStore(makeRepository(), { fallback: 'default' })
    store.prime({ old: 'remove me', shared: 'old' })

    store.prime({ current: 'new', shared: 'new' })

    expect(store.get('old')).toBeUndefined()
    expect(store.getOptimistic('old')).toBeUndefined()
    expect(store.getAll()).toEqual({ fallback: 'default', current: 'new', shared: 'new' })
    expect(store.getAllOptimistic()).toEqual({
      fallback: 'default',
      current: 'new',
      shared: 'new'
    })
  })

  it('SS-3 getAll 每次返回独立的顶层对象，调用方改动不污染 Store 或 defaults', () => {
    const store = new SettingsStore(makeRepository(), { fallback: 'default' })
    store.prime({ persisted: 'value' })

    const first = store.getAll()
    first.persisted = 'mutated'
    first.fallback = 'mutated'
    first.extra = 'mutated'
    delete first.persisted

    expect(store.getAll()).toEqual({ fallback: 'default', persisted: 'value' })
    expect(store.getAllOptimistic()).toEqual({ fallback: 'default', persisted: 'value' })
    expect(store.get('extra')).toBeUndefined()
    expect(store.getOptimistic('extra')).toBeUndefined()

    const optimistic = store.getAllOptimistic()
    optimistic.persisted = 'also mutated'
    expect(store.getOptimistic('persisted')).toBe('value')
  })

  it('SS-4 init 原样传播读取错误，且不触发任何写入', async () => {
    const failure = new Error('load failed')
    const repository = makeRepository()
    repository.findAll.mockRejectedValueOnce(failure)
    const store = new SettingsStore(repository, { fallback: 'default' })

    await expect(store.init()).rejects.toBe(failure)

    expect(repository.upsert).not.toHaveBeenCalled()
    expect(repository.remove).not.toHaveBeenCalled()
    expect(store.get('fallback')).toBe('default')
  })
})

describe('SettingsStore · 乐观写与 FIFO', () => {
  it('SS-5 set 立即可见，但返回 Promise 等到 durable 写完成才结算', async () => {
    const repository = makeRepository({ key: 'old' })
    const write = deferred<void>()
    repository.upsert.mockImplementation(async (key, value) => {
      await write.promise
      repository.durable.set(key, value)
    })
    const store = new SettingsStore(repository)
    await store.init()
    let settled = false

    const pending = store.set('key', 'new')
    void pending.then(() => {
      settled = true
    })

    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('new')
    expect(store.getAll()).toEqual({ key: 'old' })
    expect(store.getAllOptimistic()).toEqual({ key: 'new' })
    await flushMicrotasks()
    expect(repository.upsert).toHaveBeenCalledWith('key', 'new')
    expect(settled).toBe(false)
    expect(repository.durable.get('key')).toBe('old')

    write.resolve()
    await expect(pending).resolves.toBeUndefined()
    expect(settled).toBe(true)
    expect(repository.durable.get('key')).toBe('new')
    expect(store.get('key')).toBe('new')
    expect(store.getOptimistic('key')).toBe('new')
  })

  it('SS-6 remove 乐观视图立即露出默认值，committed 与返回 Promise 都等 durable 删除', async () => {
    const repository = makeRepository({ key: 'persisted' })
    const deletion = deferred<void>()
    repository.remove.mockImplementation(async (key) => {
      await deletion.promise
      repository.durable.delete(key)
    })
    const store = new SettingsStore(repository, { key: 'default' })
    await store.init()
    let settled = false

    const pending = store.remove('key')
    void pending.then(() => {
      settled = true
    })

    expect(store.get('key')).toBe('persisted')
    expect(store.getOptimistic('key')).toBe('default')
    expect(store.getAll()).toEqual({ key: 'persisted' })
    expect(store.getAllOptimistic()).toEqual({ key: 'default' })
    await flushMicrotasks()
    expect(repository.remove).toHaveBeenCalledWith('key')
    expect(settled).toBe(false)
    expect(repository.durable.get('key')).toBe('persisted')

    deletion.resolve()
    await expect(pending).resolves.toBeUndefined()
    expect(settled).toBe(true)
    expect(repository.durable.has('key')).toBe(false)
    expect(store.get('key')).toBe('default')
    expect(store.getOptimistic('key')).toBe('default')
  })

  it('SS-7 set → set → remove 严格按调用顺序串行，前一笔未释放时后一笔不开始', async () => {
    const repository = makeRepository()
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()]
    const started: string[] = []
    repository.upsert.mockImplementation(async (_key, value) => {
      started.push(`set:${value}`)
      await gates[value === 'v1' ? 0 : 1].promise
    })
    repository.remove.mockImplementation(async () => {
      started.push('remove')
      await gates[2].promise
    })
    const store = new SettingsStore(repository)

    const first = store.set('key', 'v1')
    const second = store.set('key', 'v2')
    const third = store.remove('key')
    await flushMicrotasks()
    expect(started).toEqual(['set:v1'])

    gates[0].resolve()
    await first
    await flushMicrotasks()
    expect(started).toEqual(['set:v1', 'set:v2'])

    gates[1].resolve()
    await second
    await flushMicrotasks()
    expect(started).toEqual(['set:v1', 'set:v2', 'remove'])

    gates[2].resolve()
    await third
    expect(repository.upsert.mock.calls.map(([, value]) => value)).toEqual(['v1', 'v2'])
    expect(repository.remove).toHaveBeenCalledTimes(1)
  })

  it('SS-8 删除不存在的键也等待 repository 成功，且不制造快照条目', async () => {
    const repository = makeRepository()
    const store = new SettingsStore(repository, { fallback: 'default' })
    await store.init()

    await expect(store.remove('missing')).resolves.toBeUndefined()

    expect(repository.remove).toHaveBeenCalledWith('missing')
    expect(store.get('missing')).toBeUndefined()
    expect(store.getOptimistic('missing')).toBeUndefined()
    expect(store.getAll()).toEqual({ fallback: 'default' })
    expect(store.getAllOptimistic()).toEqual({ fallback: 'default' })
  })
})

describe('SettingsStore · 失败回滚与确认状态', () => {
  it('SS-9 set 失败返回原错误并恢复持久旧值，后续写不被毒化', async () => {
    const failure = new Error('set failed')
    const repository = makeRepository({ key: 'old' })
    repository.upsert.mockRejectedValueOnce(failure)
    const store = new SettingsStore(repository)
    await store.init()

    await expect(store.set('key', 'broken')).rejects.toBe(failure)
    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('old')
    expect(repository.durable.get('key')).toBe('old')

    await expect(store.set('key', 'after failure')).resolves.toBeUndefined()
    expect(store.get('key')).toBe('after failure')
    expect(store.getOptimistic('key')).toBe('after failure')
    expect(repository.durable.get('key')).toBe('after failure')
  })

  it('SS-10 remove 失败返回原错误并恢复旧值，后续删除仍可成功', async () => {
    const failure = new Error('remove failed')
    const repository = makeRepository({ key: 'old' })
    repository.remove.mockRejectedValueOnce(failure)
    const store = new SettingsStore(repository)
    await store.init()

    await expect(store.remove('key')).rejects.toBe(failure)
    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('old')

    await expect(store.remove('key')).resolves.toBeUndefined()
    expect(store.get('key')).toBeUndefined()
    expect(store.getOptimistic('key')).toBeUndefined()
    expect(repository.durable.has('key')).toBe(false)
  })

  it('SS-11 新键写失败且没有最后确认值时重新露出默认值', async () => {
    const failure = new Error('new key failed')
    const repository = makeRepository()
    repository.upsert.mockRejectedValueOnce(failure)
    const store = new SettingsStore(repository, { key: 'default' })

    const pending = store.set('key', 'optimistic')
    expect(store.get('key')).toBe('default')
    expect(store.getOptimistic('key')).toBe('optimistic')
    await expect(pending).rejects.toBe(failure)

    expect(store.get('key')).toBe('default')
    expect(store.getOptimistic('key')).toBe('default')
    expect(store.getAll()).toEqual({ key: 'default' })
    expect(store.getAllOptimistic()).toEqual({ key: 'default' })
    expect(repository.durable.has('key')).toBe(false)
  })

  it('SS-12 同键旧写失败不会覆盖较新的乐观写', async () => {
    const repository = makeRepository({ key: 'old' })
    const firstWrite = deferred<void>()
    const secondWrite = deferred<void>()
    const firstFailure = new Error('older write failed')
    repository.upsert
      .mockImplementationOnce(async () => firstWrite.promise)
      .mockImplementationOnce(async (key, value) => {
        await secondWrite.promise
        repository.durable.set(key, value)
      })
    const store = new SettingsStore(repository)
    await store.init()

    const first = store.set('key', 'v1')
    const second = store.set('key', 'v2')
    await flushMicrotasks()
    const firstRejection = expect(first).rejects.toBe(firstFailure)
    firstWrite.reject(firstFailure)
    await firstRejection

    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('v2')
    secondWrite.resolve()
    await expect(second).resolves.toBeUndefined()
    expect(store.get('key')).toBe('v2')
    expect(store.getOptimistic('key')).toBe('v2')
    expect(repository.durable.get('key')).toBe('v2')
  })

  it('SS-13 old → set(v1) → set(v2) 两笔都失败，最终恢复 old 而不是未确认的 v1', async () => {
    const repository = makeRepository({ key: 'old' })
    const writes = [deferred<void>(), deferred<void>()]
    const failures = [new Error('v1 failed'), new Error('v2 failed')]
    repository.upsert
      .mockImplementationOnce(async () => writes[0].promise)
      .mockImplementationOnce(async () => writes[1].promise)
    const store = new SettingsStore(repository)
    await store.init()

    const first = store.set('key', 'v1')
    const second = store.set('key', 'v2')
    await flushMicrotasks()
    const firstRejection = expect(first).rejects.toBe(failures[0])
    writes[0].reject(failures[0])
    await firstRejection
    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('v2')

    await flushMicrotasks()
    const secondRejection = expect(second).rejects.toBe(failures[1])
    writes[1].reject(failures[1])
    await secondRejection

    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('old')
    expect(store.getAll()).toEqual({ key: 'old' })
    expect(store.getAllOptimistic()).toEqual({ key: 'old' })
    expect(repository.durable.get('key')).toBe('old')
  })

  it('SS-14 old → set(v1) 成功 → set(v2) 失败，最终恢复最后确认的 v1', async () => {
    const repository = makeRepository({ key: 'old' })
    const firstWrite = deferred<void>()
    const secondFailure = new Error('v2 failed')
    repository.upsert
      .mockImplementationOnce(async (key, value) => {
        await firstWrite.promise
        repository.durable.set(key, value)
      })
      .mockRejectedValueOnce(secondFailure)
    const store = new SettingsStore(repository)
    await store.init()

    const first = store.set('key', 'v1')
    const second = store.set('key', 'v2')
    await flushMicrotasks()
    firstWrite.resolve()
    await first
    expect(store.get('key')).toBe('v1')
    expect(store.getOptimistic('key')).toBe('v2')
    expect(store.getAll()).toEqual({ key: 'v1' })
    expect(store.getAllOptimistic()).toEqual({ key: 'v2' })

    await expect(second).rejects.toBe(secondFailure)
    expect(store.get('key')).toBe('v1')
    expect(store.getOptimistic('key')).toBe('v1')
    expect(repository.durable.get('key')).toBe('v1')
  })

  it('SS-15 set/remove 组合只回滚到最后确认状态：v1 成功后删除失败回 v1；删除成功后写失败露出默认值', async () => {
    const repository = makeRepository({ key: 'old' })
    const store = new SettingsStore(repository, { key: 'default' })
    await store.init()

    await store.set('key', 'v1')
    const removeFailure = new Error('remove after v1 failed')
    repository.remove.mockRejectedValueOnce(removeFailure)
    await expect(store.remove('key')).rejects.toBe(removeFailure)
    expect(store.get('key')).toBe('v1')
    expect(store.getOptimistic('key')).toBe('v1')
    expect(repository.durable.get('key')).toBe('v1')

    await store.remove('key')
    expect(store.get('key')).toBe('default')
    expect(store.getOptimistic('key')).toBe('default')
    const setFailure = new Error('set after confirmed remove failed')
    repository.upsert.mockRejectedValueOnce(setFailure)
    await expect(store.set('key', 'v2')).rejects.toBe(setFailure)
    expect(store.get('key')).toBe('default')
    expect(store.getOptimistic('key')).toBe('default')
    expect(repository.durable.has('key')).toBe(false)
  })

  it('SS-16 beforeWrite 只推迟 SQL，不把 set/remove 的乐观快照推迟到 microtask', async () => {
    const repository = makeRepository({ key: 'old' })
    const gate = deferred<void>()
    const beforeWrite = vi.fn(() => gate.promise)
    const store = new SettingsStore(repository, { fallback: 'default' })
    await store.init()

    const pendingSet = store.set('key', 'new', beforeWrite)
    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('new')
    expect(repository.upsert).not.toHaveBeenCalled()
    await flushMicrotasks()
    expect(beforeWrite).toHaveBeenCalledTimes(1)
    expect(repository.upsert).not.toHaveBeenCalled()

    gate.resolve()
    await expect(pendingSet).resolves.toBeUndefined()
    expect(repository.upsert).toHaveBeenCalledWith('key', 'new')
    expect(store.get('key')).toBe('new')
    expect(store.getOptimistic('key')).toBe('new')

    const removalGate = deferred<void>()
    const pendingRemove = store.remove('key', () => removalGate.promise)
    expect(store.get('key')).toBe('new')
    expect(store.getOptimistic('key')).toBeUndefined()
    expect(store.getAll()).toEqual({ fallback: 'default', key: 'new' })
    expect(store.getAllOptimistic()).toEqual({ fallback: 'default' })
    await flushMicrotasks()
    expect(repository.remove).not.toHaveBeenCalled()

    removalGate.resolve()
    await expect(pendingRemove).resolves.toBeUndefined()
    expect(store.get('key')).toBeUndefined()
    expect(store.getOptimistic('key')).toBeUndefined()
  })
})

describe('SettingsStore · update 读改写 FIFO', () => {
  it('SS-17 两个并发 update 在第一笔 upsert 后排住第二笔 merge；释放后它读到第一笔已提交的键', async () => {
    const repository = makeRepository()
    const firstWriteStarted = deferred<void>()
    const releaseFirstWrite = deferred<void>()
    const mergeInputs: Array<Record<string, string>> = []
    const firstMerge = vi.fn((current: string | undefined) => {
      mergeInputs.push(JSON.parse(current ?? '{}') as Record<string, string>)
      return JSON.stringify({ ...JSON.parse(current ?? '{}'), first: 'one' })
    })
    const secondMerge = vi.fn((current: string | undefined) => {
      mergeInputs.push(JSON.parse(current ?? '{}') as Record<string, string>)
      return JSON.stringify({ ...JSON.parse(current ?? '{}'), second: 'two' })
    })
    let writeIndex = 0
    repository.upsert.mockImplementation(async (key, value) => {
      if (writeIndex++ === 0) {
        firstWriteStarted.resolve()
        await releaseFirstWrite.promise
      }
      repository.durable.set(key, value)
    })
    const store = new SettingsStore(repository)
    await store.init()

    const first = store.update('key', firstMerge)
    const second = store.update('key', secondMerge)
    await firstWriteStarted.promise
    await flushMicrotasks()

    expect(firstMerge).toHaveBeenCalledTimes(1)
    expect(secondMerge).not.toHaveBeenCalled()
    expect(repository.upsert).toHaveBeenCalledTimes(1)
    expect(repository.durable.has('key')).toBe(false)

    releaseFirstWrite.resolve()
    await expect(first).resolves.toBeUndefined()
    await expect(second).resolves.toBeUndefined()

    expect(secondMerge).toHaveBeenCalledTimes(1)
    expect(mergeInputs).toEqual([{}, { first: 'one' }])
    expect(repository.upsert.mock.calls.map(([, value]) => JSON.parse(value))).toEqual([
      { first: 'one' },
      { first: 'one', second: 'two' }
    ])
    expect(JSON.parse(store.get('key')!)).toEqual({ first: 'one', second: 'two' })
    expect(JSON.parse(store.getOptimistic('key')!)).toEqual({ first: 'one', second: 'two' })
  })

  it('SS-18 merge 同步抛错原样传播、零 upsert；后续 set 与 update 都恢复可用', async () => {
    const repository = makeRepository({ key: 'old' })
    const failure = new Error('merge failed synchronously')
    const store = new SettingsStore(repository)
    await store.init()

    await expect(
      store.update('key', () => {
        throw failure
      })
    ).rejects.toBe(failure)

    expect(repository.upsert).not.toHaveBeenCalled()
    expect(store.get('key')).toBe('old')
    expect(store.getOptimistic('key')).toBe('old')

    await expect(store.set('key', 'after failure')).resolves.toBeUndefined()
    const merge = vi.fn((current: string | undefined) => `${current}+updated`)
    await expect(store.update('key', merge)).resolves.toBeUndefined()

    expect(merge).toHaveBeenCalledWith('after failure')
    expect(store.get('key')).toBe('after failure+updated')
    expect(repository.durable.get('key')).toBe('after failure+updated')
  })

  it('SS-19 set → update → set → update 严格串行，两个 merge 分别读到 committed v1/v2', async () => {
    const repository = makeRepository()
    const gates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()]
    const started = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()]
    const events: string[] = []
    const mergeInputs: Array<string | undefined> = []
    repository.upsert.mockImplementation(async (key, value) => {
      const index = ['v1', 'u1', 'v2', 'u2'].indexOf(value)
      events.push(`upsert:${value}:start`)
      started[index].resolve()
      await gates[index].promise
      repository.durable.set(key, value)
      events.push(`upsert:${value}:end`)
    })
    const store = new SettingsStore(repository)
    await store.init()

    const writes = [
      store.set('key', 'v1'),
      store.update('key', (current) => {
        mergeInputs.push(current)
        events.push(`merge:${current}`)
        return 'u1'
      }),
      store.set('key', 'v2'),
      store.update('key', (current) => {
        mergeInputs.push(current)
        events.push(`merge:${current}`)
        return 'u2'
      })
    ]

    for (let index = 0; index < gates.length; index++) {
      await started[index].promise
      expect(events.at(-1)).toBe(`upsert:${['v1', 'u1', 'v2', 'u2'][index]}:start`)
      expect(repository.upsert).toHaveBeenCalledTimes(index + 1)
      expect(events.filter((event) => event.endsWith(':start'))).toHaveLength(index + 1)
      gates[index].resolve()
      await writes[index]
      await flushMicrotasks()
    }
    await Promise.all(writes)

    expect(mergeInputs).toEqual(['v1', 'v2'])
    expect(events).toEqual([
      'upsert:v1:start',
      'upsert:v1:end',
      'merge:v1',
      'upsert:u1:start',
      'upsert:u1:end',
      'upsert:v2:start',
      'upsert:v2:end',
      'merge:v2',
      'upsert:u2:start',
      'upsert:u2:end'
    ])
    expect(store.get('key')).toBe('u2')
    expect(repository.durable.get('key')).toBe('u2')
  })

  const updateLaterCases = (['set', 'remove'] as const).flatMap((operation) =>
    [true, false].flatMap((updateSucceeds) =>
      [true, false].map((laterSucceeds) => ({
        id: `SS-${operation === 'set' ? 20 : 21}-${
          updateSucceeds ? (laterSucceeds ? 'a' : 'b') : laterSucceeds ? 'c' : 'd'
        }`,
        operation,
        updateSucceeds,
        laterSucceeds
      }))
    )
  )

  it.each(updateLaterCases)(
    '$id update→$operation 混排：U=$updateSucceeds、后写=$laterSucceeds 时旧 update 不覆盖新乐观值，最终三视图一致',
    async ({ operation, updateSucceeds, laterSucceeds }) => {
      const repository = makeRepository({ key: 'old' })
      const updateGate = deferred<void>()
      const laterGate = deferred<void>()
      const laterStarted = deferred<void>()
      const updateFailure = new Error('update failed')
      const laterFailure = new Error(`${operation} failed`)
      const events: string[] = []
      repository.upsert.mockImplementation(async (key, value) => {
        events.push(`upsert:${value}`)
        if (value === 'old+update' && !updateSucceeds) throw updateFailure
        if (value === 'from-set' && !laterSucceeds) throw laterFailure
        repository.durable.set(key, value)
      })
      repository.remove.mockImplementation(async (key) => {
        events.push('remove')
        if (!laterSucceeds) throw laterFailure
        repository.durable.delete(key)
      })
      const store = new SettingsStore(repository)
      await store.init()
      const merge = vi.fn((current: string | undefined) => `${current}+update`)

      const update = store.update('key', merge, () => updateGate.promise)
      const later =
        operation === 'set'
          ? store.set('key', 'from-set', async () => {
              laterStarted.resolve()
              await laterGate.promise
            })
          : store.remove('key', async () => {
              laterStarted.resolve()
              await laterGate.promise
            })
      const updateAssertion = updateSucceeds
        ? expect(update).resolves.toBeUndefined()
        : expect(update).rejects.toBe(updateFailure)
      const laterAssertion = laterSucceeds
        ? expect(later).resolves.toBeUndefined()
        : expect(later).rejects.toBe(laterFailure)
      const laterOptimistic = operation === 'set' ? { key: 'from-set' } : {}

      expect(store.getAll()).toEqual({ key: 'old' })
      expect(store.getAllOptimistic()).toEqual(laterOptimistic)
      updateGate.resolve()
      await updateAssertion
      await laterStarted.promise

      expect(merge).toHaveBeenCalledWith('old')
      expect(store.getAll()).toEqual({
        key: updateSucceeds ? 'old+update' : 'old'
      })
      expect(store.getAllOptimistic()).toEqual(laterOptimistic)
      expect(events).toEqual(['upsert:old+update'])

      laterGate.resolve()
      await laterAssertion

      const expected = laterSucceeds
        ? operation === 'set'
          ? { key: 'from-set' }
          : {}
        : { key: updateSucceeds ? 'old+update' : 'old' }
      expect(events).toEqual([
        'upsert:old+update',
        operation === 'set' ? 'upsert:from-set' : 'remove'
      ])
      expect(store.getAll()).toEqual(expected)
      expect(store.getAllOptimistic()).toEqual(expected)
      expect(Object.fromEntries(repository.durable)).toEqual(expected)
    }
  )
})
