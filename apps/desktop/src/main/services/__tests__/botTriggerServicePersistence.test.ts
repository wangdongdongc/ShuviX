import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore, type SettingsRepository, type SettingsValues } from '@shuvix/app-storage'
import type { BotBinding, TriggerPayloadMap } from '@shuvix/agent-runtime'
import type { BotEntry } from '../botService'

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

const mocks = vi.hoisted(() => ({
  bots: [] as BotEntry[],
  store: undefined as SettingsStore | undefined,
  create: vi.fn<(input: Record<string, unknown>) => { id: string }>(),
  ensure: vi.fn<(id: string) => Promise<unknown>>(),
  resolveRunConfig: vi.fn<(id: string) => Promise<unknown>>(),
  record: vi.fn<(input: Record<string, unknown>) => string>(),
  finish: vi.fn(),
  commit: vi.fn<() => Promise<void>>(),
  publish: vi.fn()
}))

vi.mock('../botService', () => ({ botService: { listAll: () => mocks.bots } }))
vi.mock('../projectService', () => ({ projectService: { projectsNamed: () => [] } }))
vi.mock('../sessionService', () => ({
  sessionService: {
    create: mocks.create,
    ensureAgentSession: mocks.ensure,
    resolveRunConfig: mocks.resolveRunConfig
  }
}))
vi.mock('../dailyNotes', () => ({ ensureDailyDir: vi.fn() }))
vi.mock('../trackingNotes', () => ({
  ensureTrackingDir: vi.fn(),
  commitTrackingChanges: mocks.commit
}))
vi.mock('../triggerLogService', () => ({
  triggerLogService: { record: mocks.record, finish: mocks.finish }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: mocks.publish } }))
vi.mock('../../dao/settingsDao', () => ({
  // SettingsService itself is real; only its desktop DAO binding is redirected to the real test Store.
  desktopSettings: {
    get: (key: string) => mocks.store!.get(key),
    getAll: () => mocks.store!.getAll(),
    set: (key: string, value: string) => mocks.store!.set(key, value),
    remove: (key: string) => mocks.store!.remove(key),
    update: (key: string, merge: (current: string | undefined) => string) =>
      mocks.store!.update(key, merge)
  }
}))

import { BotTriggerService, bindingKey, LAST_FIRED_KEY } from '../botTriggerService'

const TICK: BotBinding = { trigger: 'timer.fired', message: 'Tick.' }

function bot(name: string): BotEntry {
  return {
    file: {
      name,
      objectId: `bot:${name}`,
      displayName: name,
      description: '',
      body: '',
      bindings: [TICK]
    },
    basePath: `/bots/${name}.md`
  }
}

function payload(firedAt: string): TriggerPayloadMap['timer.fired'] {
  return {
    sourceId: 'timer:test',
    firedAt,
    local: { date: '2026-10-24', time: '18:00', weekday: 6, hour: 18, minute: 0 }
  }
}

beforeEach(() => {
  mocks.bots = []
  mocks.store = undefined
  for (const mock of [
    mocks.create,
    mocks.ensure,
    mocks.resolveRunConfig,
    mocks.record,
    mocks.finish,
    mocks.commit,
    mocks.publish
  ]) {
    mock.mockReset()
  }
  mocks.resolveRunConfig.mockResolvedValue(undefined)
  mocks.record.mockReturnValue('log')
  mocks.commit.mockResolvedValue(undefined)
})

describe('BotTriggerService · 真实 SettingsStore/SettingsService 的 lastFired 并发', () => {
  it('BTPERSIST-1 第一笔 upsert 未释放时第二条 prompt 已完成；最终两个 bindingKey 都保留', async () => {
    const durable = new Map<string, string>()
    const firstUpsertStarted = deferred<void>()
    const releaseFirstUpsert = deferred<void>()
    const upsertInputs: SettingsValues[] = []
    let upsertCount = 0
    const upsert = vi.fn(async (key: string, value: string) => {
      upsertInputs.push(JSON.parse(value) as SettingsValues)
      if (upsertCount++ === 0) {
        firstUpsertStarted.resolve()
        await releaseFirstUpsert.promise
      }
      durable.set(key, value)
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
    mocks.store = store

    const secondUpdateQueued = deferred<void>()
    const originalUpdate = store.update.bind(store)
    let updateCount = 0
    vi.spyOn(store, 'update').mockImplementation((key, merge) => {
      const pending = originalUpdate(key, merge)
      if (++updateCount === 2) secondUpdateQueued.resolve()
      return pending
    })

    type PromptResult = { error?: string; cutShort?: string }
    const prompts = new Map<string, Deferred<PromptResult>>()
    const bothPromptsStarted = deferred<void>()
    mocks.create.mockReturnValueOnce({ id: 's-1' }).mockReturnValueOnce({ id: 's-2' })
    mocks.ensure.mockImplementation(async (id: string) => ({
      maskTexts: async (texts: readonly string[]) => [...texts],
      prompt: () => {
        const run = deferred<PromptResult>()
        prompts.set(id, run)
        if (prompts.size === 2) bothPromptsStarted.resolve()
        return run.promise
      }
    }))
    const allRunsFinished = deferred<void>()
    mocks.commit.mockImplementation(async () => {
      if (mocks.commit.mock.calls.length === 2) allRunsFinished.resolve()
    })

    const firstBot = bot('first')
    const secondBot = bot('second')
    const firstKey = bindingKey(firstBot, 0, 'timer.fired')
    const secondKey = bindingKey(secondBot, 0, 'timer.fired')
    const firedAt = '2026-10-24T10:00:00.000Z'
    mocks.bots = [firstBot, secondBot]
    const service = new BotTriggerService()
    service.fire('timer.fired', payload(firedAt))
    await bothPromptsStarted.promise

    prompts.get('s-1')!.resolve({})
    await firstUpsertStarted.promise
    prompts.get('s-2')!.resolve({})
    await secondUpdateQueued.promise

    expect(upsert).toHaveBeenCalledTimes(1)
    expect(upsertInputs).toEqual([{ [firstKey]: firedAt }])
    expect(durable.has(LAST_FIRED_KEY)).toBe(false)
    expect(mocks.publish).not.toHaveBeenCalled()

    releaseFirstUpsert.resolve()
    await allRunsFinished.promise

    const expected = { [firstKey]: firedAt, [secondKey]: firedAt }
    expect(upsertInputs).toEqual([{ [firstKey]: firedAt }, expected])
    expect(JSON.parse(durable.get(LAST_FIRED_KEY)!)).toEqual(expected)
    expect(JSON.parse(store.get(LAST_FIRED_KEY)!)).toEqual(expected)
    expect(mocks.publish.mock.calls).toEqual([
      [{ type: 'settings.changed', keys: [LAST_FIRED_KEY] }],
      [{ type: 'settings.changed', keys: [LAST_FIRED_KEY] }]
    ])
  })
})
