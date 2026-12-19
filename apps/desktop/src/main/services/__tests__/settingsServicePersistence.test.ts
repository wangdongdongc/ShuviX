import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore, type SettingsRepository } from '@shuvix/app-storage'

const mocks = vi.hoisted(() => {
  const durable = new Map<string, string>()
  return {
    durable,
    desktopSettings: {
      getAll: vi.fn(() => Object.fromEntries(durable)),
      get: vi.fn((key: string) => durable.get(key)),
      getAllOptimistic: vi.fn(() => Object.fromEntries(durable)),
      getOptimistic: vi.fn((key: string) => durable.get(key)),
      set: vi.fn<(key: string, value: string) => Promise<void>>(),
      remove: vi.fn<(key: string) => Promise<void>>(),
      update:
        vi.fn<(key: string, merge: (current: string | undefined) => string) => Promise<void>>()
    },
    publish: vi.fn()
  }
})

vi.mock('../../dao/settingsDao', () => ({
  desktopSettings: mocks.desktopSettings,
  settingsDao: {
    findByKey: (key: string) => mocks.desktopSettings.get(key),
    findOptimistic: (key: string) => mocks.desktopSettings.getOptimistic(key),
    findAll: () => mocks.desktopSettings.getAll()
  }
}))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: mocks.publish } }))

import { SettingsService } from '../settingsService'
import { settingsDao } from '../../dao/settingsDao'

interface Deferred {
  promise: Promise<void>
  resolve(): void
}

function deferred(): Deferred {
  let resolvePromise!: () => void
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  mocks.durable.clear()
  mocks.desktopSettings.set.mockReset()
  mocks.desktopSettings.remove.mockReset()
  mocks.desktopSettings.update.mockReset()
  mocks.desktopSettings.get.mockClear()
  mocks.desktopSettings.getAll.mockClear()
  mocks.desktopSettings.getOptimistic.mockClear()
  mocks.desktopSettings.getAllOptimistic.mockClear()
  mocks.publish.mockReset()
})

describe('SettingsService · durable 写后才发布', () => {
  it('DS-1 set 的 durable Promise 未释放时零事件；成功后一次且发布时 repo 已是新值', async () => {
    const write = deferred()
    const snapshotsAtPublish: Array<Record<string, string>> = []
    mocks.desktopSettings.set.mockImplementation(async (key, value) => {
      await write.promise
      mocks.durable.set(key, value)
    })
    mocks.publish.mockImplementation(() => {
      snapshotsAtPublish.push(Object.fromEntries(mocks.durable))
    })
    const service = new SettingsService()

    const pending = service.set('general.theme', 'dark')
    await flushMicrotasks()
    expect(mocks.publish).not.toHaveBeenCalled()

    write.resolve()
    await expect(pending).resolves.toBeUndefined()

    expect(mocks.publish).toHaveBeenCalledTimes(1)
    expect(mocks.publish).toHaveBeenCalledWith({
      type: 'settings.changed',
      keys: ['general.theme']
    })
    expect(snapshotsAtPublish).toEqual([{ 'general.theme': 'dark' }])
  })

  it('DS-2 remove 的 durable Promise 未释放时零事件；成功删除后一次且发布时 repo 已无此键', async () => {
    mocks.durable.set('general.theme', 'dark')
    const deletion = deferred()
    const snapshotsAtPublish: Array<Record<string, string>> = []
    mocks.desktopSettings.remove.mockImplementation(async (key) => {
      await deletion.promise
      mocks.durable.delete(key)
    })
    mocks.publish.mockImplementation(() => {
      snapshotsAtPublish.push(Object.fromEntries(mocks.durable))
    })
    const service = new SettingsService()

    const pending = service.remove('general.theme')
    await flushMicrotasks()
    expect(mocks.publish).not.toHaveBeenCalled()

    deletion.resolve()
    await expect(pending).resolves.toBeUndefined()

    expect(mocks.publish).toHaveBeenCalledTimes(1)
    expect(mocks.publish).toHaveBeenCalledWith({
      type: 'settings.changed',
      keys: ['general.theme']
    })
    expect(snapshotsAtPublish).toEqual([{}])
  })

  it('DS-3 set 失败原样传播且零事件，后续成功写仍只发一次', async () => {
    const failure = new Error('durable set failed')
    mocks.desktopSettings.set
      .mockRejectedValueOnce(failure)
      .mockImplementation(async (key, value) => {
        mocks.durable.set(key, value)
      })
    const service = new SettingsService()

    await expect(service.set('key', 'broken')).rejects.toBe(failure)
    expect(mocks.publish).not.toHaveBeenCalled()

    await service.set('key', 'value')
    expect(mocks.durable.get('key')).toBe('value')
    expect(mocks.publish).toHaveBeenCalledTimes(1)
    expect(mocks.publish).toHaveBeenCalledWith({ type: 'settings.changed', keys: ['key'] })
  })

  it('DS-4 remove 失败原样传播且零事件，后续成功删除仍只发一次', async () => {
    mocks.durable.set('key', 'old')
    const failure = new Error('durable remove failed')
    mocks.desktopSettings.remove.mockRejectedValueOnce(failure).mockImplementation(async (key) => {
      mocks.durable.delete(key)
    })
    const service = new SettingsService()

    await expect(service.remove('key')).rejects.toBe(failure)
    expect(mocks.publish).not.toHaveBeenCalled()
    expect(mocks.durable.get('key')).toBe('old')

    await service.remove('key')
    expect(mocks.durable.has('key')).toBe(false)
    expect(mocks.publish).toHaveBeenCalledTimes(1)
    expect(mocks.publish).toHaveBeenCalledWith({ type: 'settings.changed', keys: ['key'] })
  })

  it('DS-5 v1 成功事件时 v2 已乐观但未落库：公开 get/getAll=v1；v2 失败不补发纠正事件', async () => {
    const durable = new Map<string, string>([['key', 'old']])
    const firstWriteStarted = deferred()
    const releaseFirstWrite = deferred()
    const secondWriteStarted = deferred()
    const releaseSecondWrite = deferred()
    const secondFailure = new Error('v2 durable write failed')
    const upsert = vi
      .fn<(key: string, value: string) => Promise<void>>()
      .mockImplementationOnce(async (key, value) => {
        firstWriteStarted.resolve()
        await releaseFirstWrite.promise
        durable.set(key, value)
      })
      .mockImplementationOnce(async () => {
        secondWriteStarted.resolve()
        await releaseSecondWrite.promise
        throw secondFailure
      })
    const repository: SettingsRepository = {
      findAll: async () => Object.fromEntries(durable),
      upsert,
      remove: async (key) => {
        durable.delete(key)
      }
    }
    const store = new SettingsStore(repository)
    await store.init()
    mocks.desktopSettings.set.mockImplementation((key, value) => store.set(key, value))
    mocks.desktopSettings.get.mockImplementation((key) => store.get(key))
    mocks.desktopSettings.getAll.mockImplementation(() => store.getAll())
    mocks.desktopSettings.getOptimistic.mockImplementation((key) => store.getOptimistic(key))
    mocks.desktopSettings.getAllOptimistic.mockImplementation(() => store.getAllOptimistic())
    const service = new SettingsService()
    const snapshots: Array<{
      service: string | undefined
      serviceAll: Record<string, string>
      facade: string | undefined
      facadeAll: Record<string, string>
      ui: string | undefined
      durable: string | undefined
    }> = []
    mocks.publish.mockImplementation(() => {
      snapshots.push({
        service: service.get('key'),
        serviceAll: service.getAll(),
        facade: settingsDao.findByKey('key'),
        facadeAll: settingsDao.findAll(),
        ui: mocks.desktopSettings.getOptimistic('key'),
        durable: durable.get('key')
      })
    })

    const first = service.set('key', 'v1')
    const second = service.set('key', 'v2')
    const secondRejection = expect(second).rejects.toBe(secondFailure)
    expect(service.get('key')).toBe('old')
    expect(service.getAll()).toEqual({ key: 'old' })
    expect(settingsDao.findOptimistic('key')).toBe('v2')
    expect(mocks.desktopSettings.getAllOptimistic()).toEqual({ key: 'v2' })
    await firstWriteStarted.promise
    expect(upsert).toHaveBeenCalledTimes(1)

    releaseFirstWrite.resolve()
    await expect(first).resolves.toBeUndefined()
    await secondWriteStarted.promise

    expect(snapshots).toEqual([
      {
        service: 'v1',
        serviceAll: { key: 'v1' },
        facade: 'v1',
        facadeAll: { key: 'v1' },
        ui: 'v2',
        durable: 'v1'
      }
    ])
    expect(service.get('key')).toBe('v1')
    expect(service.getAll()).toEqual({ key: 'v1' })
    expect(settingsDao.findByKey('key')).toBe('v1')
    expect(settingsDao.findAll()).toEqual({ key: 'v1' })
    expect(settingsDao.findOptimistic('key')).toBe('v2')
    expect(durable.get('key')).toBe('v1')

    releaseSecondWrite.resolve()
    await secondRejection

    expect(mocks.publish).toHaveBeenCalledTimes(1)
    expect(mocks.publish).toHaveBeenCalledWith({ type: 'settings.changed', keys: ['key'] })
    expect(service.get('key')).toBe('v1')
    expect(service.getAll()).toEqual({ key: 'v1' })
    expect(settingsDao.findOptimistic('key')).toBe('v1')
    expect(durable.get('key')).toBe('v1')
  })

  it('DS-6 update 等 durable 成功后才发事件；失败原样传播且不追加事件', async () => {
    mocks.durable.set('key', 'old')
    const writeStarted = deferred()
    const releaseWrite = deferred()
    mocks.desktopSettings.update.mockImplementationOnce(async (key, merge) => {
      writeStarted.resolve()
      await releaseWrite.promise
      mocks.durable.set(key, merge(mocks.durable.get(key)))
    })
    const service = new SettingsService()

    const pending = service.update('key', (current) => `${current}-merged`)
    await writeStarted.promise
    expect(mocks.publish).not.toHaveBeenCalled()

    releaseWrite.resolve()
    await expect(pending).resolves.toBeUndefined()
    expect(mocks.durable.get('key')).toBe('old-merged')
    expect(mocks.publish).toHaveBeenCalledOnce()
    expect(mocks.publish).toHaveBeenCalledWith({ type: 'settings.changed', keys: ['key'] })

    const failure = new Error('durable update failed')
    mocks.desktopSettings.update.mockRejectedValueOnce(failure)
    await expect(service.update('key', () => 'broken')).rejects.toBe(failure)
    expect(mocks.publish).toHaveBeenCalledOnce()
  })
})
