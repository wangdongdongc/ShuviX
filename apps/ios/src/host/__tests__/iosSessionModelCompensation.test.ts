/**
 * iOS setModel 补偿并发与回执（preview）：
 *
 *   - MODEL-RACE-01 有锁会话初始 settings.model 缺键 / old：A=setModel(one) 提交后卡在 reconfigure；
 *     B=setModel(two) 成功且 agent.init 读 two；释放 A 使 reconfigure applied:false 后 A 返回 false，
 *     B 的 two 在内存/磁盘/agent.init/reload 保留；A 失败无事件，B 成功事件恰一次。
 *   - MODEL-RACE-02 A/B 都 setModel(one)，B 先成功、A 后失败：不得清键或恢复旧键覆盖 B，最终 one，仅 B 事件。
 *   - MODEL-RACE-03 A 等待 reconfigure 时 thinkingLevel/enabledTools 可在 A 未释放前完成；A 失败补偿不清其他设置；
 *     补偿写失败可观察（拒绝、无成功事件），不静默吞掉。
 *   - MODEL-RACE-04 settle/revert/删除后回收模型尝试历史（白盒内存断言，作为生产缺口哨兵）。
 */
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { DurableSession, SessionHost } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  SESSIONS_FILE,
  isSettled,
  makeState,
  readSessionsFile,
  writeStateFile
} from './support/iosProjectFixtures'
import { deferred } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  let status: SandboxStatus = { phase: 'idle' }
  const client = { realpath: vi.fn(async (path: string) => path) }
  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return client
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }
  return {
    files,
    hosts,
    catalogs: [] as unknown[],
    driver,
    client,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
    reset() {
      files.clear()
      hosts.length = 0
      this.catalogs.length = 0
      status = { phase: 'idle' }
      this.read.mockReset()
      this.write.mockReset()
      this.idebOpen.mockReset()
      this.idebDelete.mockReset()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      this.idebOpen.mockImplementation(async () => ({}))
      this.idebDelete.mockImplementation(async () => undefined)
      for (const values of [client, driver]) {
        for (const fn of Object.values(values)) fn.mockClear()
      }
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: { open: mocks.idebOpen, delete: mocks.idebDelete }
}))

vi.mock('../iosSessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosSessions')>()
  return {
    ...actual,
    createIosSessionCatalog: async (
      options: Parameters<typeof actual.createIosSessionCatalog>[0]
    ) => {
      const catalog = await actual.createIosSessionCatalog(options)
      mocks.catalogs.push(catalog)
      return catalog
    }
  }
})

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: mocks.read,
  writeHostText: mocks.write,
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    }),
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      return host
    })
  }
})

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function seedSettings(): void {
  mocks.files.set(
    'ios-settings.json',
    JSON.stringify({
      'general.defaultProvider': 'default-p',
      'general.defaultModel': 'default-m'
    })
  )
}

function seedSession(id: string, settings: Record<string, unknown> = {}): void {
  writeStateFile(
    mocks.files,
    makeState({
      sessions: [
        {
          id,
          title: 'Race Session',
          projectId: null,
          parentId: null,
          storageKind: 'durable-sqlite-1',
          settings: { enabledTools: [], runtimeEnvId: 'ios-alpine', ...settings },
          createdAt: 1000,
          updatedAt: 1000,
          lastActiveAt: 1000
        }
      ]
    })
  )
}

function lockedSession(reconfigure: (...args: unknown[]) => Promise<{ applied: boolean }>): {
  session: DurableSession
  reconfigureAgent: ReturnType<typeof vi.fn>
} {
  const reconfigureAgent = vi.fn(reconfigure)
  return {
    session: {
      lock: { conversationId: 1 },
      reconfigureAgent,
      setThinkingLevel: vi.fn(async () => undefined)
    } as unknown as DurableSession,
    reconfigureAgent
  }
}

function subscribe(api: ShuviXAPI): { events: AppEvent[]; off: () => void } {
  const events: AppEvent[] = []
  const off = api.events.subscribe((event) => events.push(event))
  return { events, off }
}

function configEvents(events: AppEvent[]): AppEvent[] {
  return events.filter((event) => event.type === 'session.configChanged')
}

beforeEach(() => {
  vi.resetModules()
  mocks.reset()
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of [...mocks.hosts]) {
    await host.closeAll().catch(() => undefined)
  }
})

describe('iOS setModel race · compensation', () => {
  it.each([
    ['missing', {}],
    ['old', { model: { provider: 'old-p', modelId: 'old-m' } }]
  ] as const)(
    'MODEL-RACE-01 初始 model %s：B 成功后的 two 不被 A 失败补偿覆盖，磁盘/agent.init/reload 一致',
    async (_label, settings) => {
      seedSettings()
      seedSession('s', settings)
      const api = await createApi()
      const { events, off } = subscribe(api)
      const host = mocks.hosts.at(-1)!
      const gateA = deferred<{ applied: boolean }>()
      const firstStarted = deferred<void>()
      let calls = 0
      const { session } = lockedSession(async () => {
        calls++
        if (calls === 1) {
          firstStarted.resolve()
          return await gateA.promise
        }
        return { applied: true }
      })
      vi.spyOn(host, 'get').mockReturnValue(session)

      const a = api.agent.setModel({ sessionId: 's', provider: 'p1', model: 'm1' })
      await firstStarted.promise
      expect(await isSettled(a)).toBe(false)
      expect((await api.session.getById('s'))?.settings.model).toEqual({
        provider: 'p1',
        modelId: 'm1'
      })

      const b = await api.agent.setModel({ sessionId: 's', provider: 'p2', model: 'm2' })
      expect(b).toMatchObject({ success: true })
      expect((await api.session.getById('s'))?.settings.model).toEqual({
        provider: 'p2',
        modelId: 'm2'
      })
      expect(await api.agent.init({ sessionId: 's' })).toMatchObject({
        provider: 'p2',
        model: 'm2'
      })
      expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's' }])

      gateA.resolve({ applied: false })
      await expect(a).resolves.toEqual({ success: false })
      expect(configEvents(events)).toHaveLength(1)
      expect((await api.session.getById('s'))?.settings.model).toEqual({
        provider: 'p2',
        modelId: 'm2'
      })
      expect(await api.agent.init({ sessionId: 's' })).toMatchObject({
        provider: 'p2',
        model: 'm2'
      })
      const disk = readSessionsFile(mocks.files).find((row) => row.id === 's')
      expect(disk?.settings).toMatchObject({
        model: { provider: 'p2', modelId: 'm2' }
      })

      vi.resetModules()
      const reloaded = await createApi()
      expect(await reloaded.agent.init({ sessionId: 's' })).toMatchObject({
        provider: 'p2',
        model: 'm2'
      })
      expect((await reloaded.session.getById('s'))?.settings.model).toEqual({
        provider: 'p2',
        modelId: 'm2'
      })
      off()
    }
  )

  it.each([
    ['missing', {}],
    ['old', { model: { provider: 'old-p', modelId: 'old-m' } }]
  ] as const)(
    'MODEL-RACE-02 初始 model %s：A/B 同值 one，B 先成功、A 后失败不得清键/恢复旧键覆盖 B',
    async (_label, settings) => {
      seedSettings()
      seedSession('s', settings)
      const api = await createApi()
      const { events, off } = subscribe(api)
      const host = mocks.hosts.at(-1)!
      const gateA = deferred<{ applied: boolean }>()
      const firstStarted = deferred<void>()
      let calls = 0
      const { session } = lockedSession(async () => {
        calls++
        if (calls === 1) {
          firstStarted.resolve()
          return await gateA.promise
        }
        return { applied: true }
      })
      vi.spyOn(host, 'get').mockReturnValue(session)

      const a = api.agent.setModel({ sessionId: 's', provider: 'same-p', model: 'same-m' })
      await firstStarted.promise
      const b = await api.agent.setModel({ sessionId: 's', provider: 'same-p', model: 'same-m' })
      expect(b).toMatchObject({ success: true })
      expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's' }])

      gateA.resolve({ applied: false })
      await expect(a).resolves.toEqual({ success: false })
      expect(configEvents(events)).toHaveLength(1)
      expect((await api.session.getById('s'))?.settings.model).toEqual({
        provider: 'same-p',
        modelId: 'same-m'
      })
      expect(readSessionsFile(mocks.files).find((row) => row.id === 's')?.settings).toMatchObject({
        model: { provider: 'same-p', modelId: 'same-m' }
      })
      expect(await api.agent.init({ sessionId: 's' })).toMatchObject({
        provider: 'same-p',
        model: 'same-m'
      })
      off()
    }
  )

  it('MODEL-RACE-03 其他设置写入在 A 未释放前完成；A 失败补偿保留其他设置并清掉缺键 model；事件不混', async () => {
    seedSettings()
    seedSession('s', { enabledTools: ['mcp:x'] })
    const api = await createApi()
    const { events, off } = subscribe(api)
    const host = mocks.hosts.at(-1)!
    const gateA = deferred<{ applied: boolean }>()
    const firstStarted = deferred<void>()
    let calls = 0
    const { session } = lockedSession(async () => {
      calls++
      if (calls === 1) {
        firstStarted.resolve()
        return await gateA.promise
      }
      return { applied: true }
    })
    vi.spyOn(host, 'get').mockReturnValue(session)

    const a = api.agent.setModel({ sessionId: 's', provider: 'p1', model: 'm1' })
    await firstStarted.promise
    expect(await isSettled(a)).toBe(false)

    await expect(api.agent.setThinkingLevel({ sessionId: 's', level: 'high' })).resolves.toEqual({
      success: true
    })
    await expect(api.session.updateEnabledTools({ id: 's', enabledTools: [] })).resolves.toEqual({
      success: true
    })
    await expect(
      api.session.updateTitle({ id: 's', title: 'Renamed during race' })
    ).resolves.toEqual({ success: true })
    // B 类写入必须在 A 未释放前完成
    expect(await isSettled(a)).toBe(false)
    expect(await api.session.getById('s')).toMatchObject({
      title: 'Renamed during race',
      settings: {
        model: { provider: 'p1', modelId: 'm1' },
        thinkingLevel: 'high',
        enabledTools: []
      }
    })
    expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's' }])

    gateA.resolve({ applied: false })
    await expect(a).resolves.toEqual({ success: false })
    const after = await api.session.getById('s')
    expect(after).toMatchObject({
      title: 'Renamed during race',
      settings: { thinkingLevel: 'high', enabledTools: [] }
    })
    expect(after?.settings).not.toHaveProperty('model')
    expect(configEvents(events)).toHaveLength(1)

    // 回滚后重试成功并正常发布一次
    await expect(
      api.agent.setModel({ sessionId: 's', provider: 'p2', model: 'm2' })
    ).resolves.toMatchObject({ success: true })
    expect(configEvents(events)).toHaveLength(2)
    expect(await api.agent.init({ sessionId: 's' })).toMatchObject({
      provider: 'p2',
      model: 'm2',
      modelMetadata: { thinkingLevel: 'high' }
    })
    off()
  })

  it('MODEL-RACE-03b 补偿写失败必须可观察拒绝且不发成功事件；恢复后重试可成功', async () => {
    seedSettings()
    seedSession('s', { enabledTools: ['mcp:x'] })
    const api = await createApi()
    const { events, off } = subscribe(api)
    const host = mocks.hosts.at(-1)!
    const gateA = deferred<{ applied: boolean }>()
    const firstStarted = deferred<void>()
    let calls = 0
    const { session } = lockedSession(async () => {
      calls++
      if (calls === 1) {
        firstStarted.resolve()
        return await gateA.promise
      }
      return { applied: true }
    })
    vi.spyOn(host, 'get').mockReturnValue(session)
    const originalWrite = mocks.write.getMockImplementation()!

    const a = api.agent.setModel({ sessionId: 's', provider: 'p1', model: 'm1' })
    await firstStarted.promise
    await expect(api.agent.setThinkingLevel({ sessionId: 's', level: 'low' })).resolves.toEqual({
      success: true
    })
    let failCompensation = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failCompensation) {
        throw new Error('model compensation write failed')
      }
      await originalWrite(path, text)
    })

    gateA.resolve({ applied: false })
    await expect(a).rejects.toThrow('model compensation write failed')
    expect(configEvents(events)).toEqual([])
    expect(await api.session.getById('s')).toMatchObject({
      settings: {
        model: { provider: 'p1', modelId: 'm1' },
        thinkingLevel: 'low',
        enabledTools: ['mcp:x']
      }
    })
    expect(readSessionsFile(mocks.files).find((row) => row.id === 's')?.settings).toMatchObject({
      model: { provider: 'p1', modelId: 'm1' }
    })

    failCompensation = false
    await expect(
      api.agent.setModel({ sessionId: 's', provider: 'p2', model: 'm2' })
    ).resolves.toMatchObject({ success: true })
    expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's' }])
    expect(await api.agent.init({ sessionId: 's' })).toMatchObject({
      provider: 'p2',
      model: 'm2',
      modelMetadata: { thinkingLevel: 'low' }
    })
    off()
  })

  it('MODEL-RACE-05 B 失败补偿等待写盘时 A settle 成功：最终模型为 A、事件无串且过期 target token 被回收', async () => {
    seedSettings()
    seedSession('s', { model: { provider: 'old-p', modelId: 'old-m' } })
    const api = await createApi()
    const { events, off } = subscribe(api)
    const host = mocks.hosts.at(-1)!
    const gateA = deferred<{ applied: boolean }>()
    const firstStarted = deferred<void>()
    let calls = 0
    const { session } = lockedSession(async () => {
      calls++
      if (calls === 1) {
        firstStarted.resolve()
        return await gateA.promise
      }
      return { applied: false }
    })
    vi.spyOn(host, 'get').mockReturnValue(session)

    const originalWrite = mocks.write.getMockImplementation()!
    const compensationPaused = deferred<void>()
    const compensationRelease = deferred<void>()
    let armCompensation = false
    let paused = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && armCompensation && !paused) {
        let rows: unknown
        try {
          rows = JSON.parse(text)
        } catch {
          rows = undefined
        }
        const target = Array.isArray(rows)
          ? (
              rows as Array<{
                id?: string
                settings?: { model?: { provider?: string; modelId?: string } }
              }>
            ).find((row) => row.id === 's')
          : undefined
        if (
          target?.settings?.model?.provider === 'pA' &&
          target?.settings?.model?.modelId === 'mA'
        ) {
          paused = true
          compensationPaused.resolve()
          await compensationRelease.promise
        }
      }
      await originalWrite(path, text)
    })

    const a = api.agent.setModel({ sessionId: 's', provider: 'pA', model: 'mA' })
    await firstStarted.promise
    armCompensation = true
    const b = api.agent.setModel({ sessionId: 's', provider: 'pB', model: 'mB' })
    await compensationPaused.promise
    expect(await isSettled(b)).toBe(false)

    // B 的补偿写仍在等盘时，A 的 reconfigure 成功并 settle 清理
    gateA.resolve({ applied: true })
    await expect(a).resolves.toMatchObject({ success: true })
    expect(await isSettled(b)).toBe(false)
    expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's' }])

    compensationRelease.resolve()
    await expect(b).resolves.toEqual({ success: false })
    expect(configEvents(events)).toHaveLength(1)
    expect((await api.session.getById('s'))?.settings.model).toEqual({
      provider: 'pA',
      modelId: 'mA'
    })
    expect(readSessionsFile(mocks.files).find((row) => row.id === 's')?.settings).toMatchObject({
      model: { provider: 'pA', modelId: 'mA' }
    })
    expect(await api.agent.init({ sessionId: 's' })).toMatchObject({
      provider: 'pA',
      model: 'mA'
    })

    const internals = mocks.catalogs.at(-1) as unknown as {
      modelAttempts: Map<number, unknown>
      modelCurrentTokens: Map<string, number>
    }
    expect(internals.modelAttempts.size).toBe(0)
    expect(internals.modelCurrentTokens.size).toBe(0)
    off()
  })

  it('MODEL-RACE-04 模型尝试历史在回滚结算与删除后回收（内部表哨兵）', async () => {
    seedSession('s')
    const { createIosSessionCatalog } = await import('../iosSessions')
    const catalog = await createIosSessionCatalog({
      membership: { admitMembership: () => () => undefined }
    })
    const internals = catalog as unknown as {
      modelAttempts: Map<number, unknown>
      modelCurrentTokens: Map<string, number>
    }

    const begun = await catalog.beginModelUpdate('s', { provider: 'p', modelId: 'm' })
    expect(begun.applied).toBe(true)
    await expect(catalog.revertModelUpdate('s', begun.token)).resolves.toEqual({
      status: 'reverted'
    })
    expect(internals.modelAttempts.size).toBe(0)
    expect(internals.modelCurrentTokens.size).toBe(0)

    const begunAgain = await catalog.beginModelUpdate('s', { provider: 'p', modelId: 'm2' })
    expect(begunAgain.applied).toBe(true)
    const plan = await catalog.prepareDeletion('s')
    expect(plan).not.toBeNull()
    await catalog.deletePreparedDeletion(plan!)
    expect(internals.modelAttempts.size).toBe(0)
    expect(internals.modelCurrentTokens.size).toBe(0)
  })
})
