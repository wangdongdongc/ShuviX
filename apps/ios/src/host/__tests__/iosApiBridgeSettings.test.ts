import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettingsStore } from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { DEFAULT_RUNTIME_ENV_SETTING_KEY } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const STATE_FILE = 'ios-state.json'
const RUNTIME_KEY = DEFAULT_RUNTIME_ENV_SETTING_KEY
const IOS_SANDBOX_ENV_ID = 'ios-alpine'
const OAUTH_DEVICE_ID_KEY = 'provider.oauthDeviceId'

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
  await Promise.resolve()
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const settingsRows = new Map<string, string>()
  const stores: SettingsStore[] = []
  let status: SandboxStatus = { phase: 'idle' }
  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return {}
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
    settingsRows,
    stores,
    driver,
    read: vi.fn(),
    write: vi.fn(),
    findAll: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
    createSettingsStore: vi.fn(),
    loginDeviceIds: [] as string[],
    visibleDeviceIds: [] as Array<string | undefined>,
    reset() {
      files.clear()
      settingsRows.clear()
      settingsRows.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, IOS_SANDBOX_ENV_ID)
      stores.length = 0
      this.loginDeviceIds.length = 0
      this.visibleDeviceIds.length = 0
      status = { phase: 'idle' }
      this.read.mockReset()
      this.write.mockReset()
      this.findAll.mockReset()
      this.upsert.mockReset()
      this.remove.mockReset()
      this.createSettingsStore.mockClear()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      this.findAll.mockImplementation(async () => Object.fromEntries(settingsRows))
      this.upsert.mockImplementation(async (key: string, value: string) => {
        settingsRows.set(key, value)
      })
      this.remove.mockImplementation(async (key: string) => {
        settingsRows.delete(key)
      })
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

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

vi.mock('../iosSettings', async () => {
  const { SettingsStore } = await import('@shuvix/app-storage')
  return {
    createIosSettingsStore: mocks.createSettingsStore.mockImplementation(
      async (defaults: Record<string, string>) => {
        const store = new SettingsStore(
          { findAll: mocks.findAll, upsert: mocks.upsert, remove: mocks.remove },
          defaults
        )
        await store.init()
        mocks.stores.push(store)
        return store
      }
    )
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      // 本文件不测内置模型播种；空目录同时避免初始化触发无关的 ios-state 写。
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      const kimiOAuth = registry.models.getProvider('kimi-coding')?.auth?.oauth
      if (kimiOAuth) {
        vi.spyOn(kimiOAuth, 'login').mockImplementation(
          async (_callbacks: unknown, loginOptions?: { getDeviceId?: () => string }) => {
            const getDeviceId = loginOptions?.getDeviceId
            if (getDeviceId) {
              const first = getDeviceId()
              const second = getDeviceId()
              mocks.loginDeviceIds.push(first, second)
              mocks.visibleDeviceIds.push(mocks.stores.at(-1)?.getOptimistic(OAUTH_DEVICE_ID_KEY))
            }
            return {
              type: 'oauth',
              access: 'test-access',
              refresh: 'test-refresh',
              expires: Date.now() + 60_000
            }
          }
        )
      }
      return registry
    })
  }
})

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function currentStore(): SettingsStore {
  return mocks.stores.at(-1)!
}

function seedState(settings: Record<string, string>, extra: Record<string, unknown> = {}): void {
  mocks.files.set(
    STATE_FILE,
    JSON.stringify({
      settings,
      providers: [],
      models: [],
      oauthRecords: {},
      projects: [],
      sessions: [],
      unreadSessionIds: [],
      aclEntries: [],
      ...extra
    })
  )
}

function deviceWriteCount(): number {
  return mocks.upsert.mock.calls.filter(([key]) => key === OAUTH_DEVICE_ID_KEY).length
}

beforeEach(() => {
  mocks.reset()
})

describe('createIosWindowApi · 中央 SettingsStore 独占设置', () => {
  it('IH-1 旧 ios-state.settings 的冲突值不可见、不读取迁移进新后端', async () => {
    seedState({
      'general.language': 'en',
      'general.defaultProvider': 'legacy-provider',
      'general.defaultModel': 'legacy-model',
      [RUNTIME_KEY]: 'legacy-host',
      [OAUTH_DEVICE_ID_KEY]: 'legacy-device'
    })
    const before = Object.fromEntries(mocks.settingsRows)

    const api = await createApi()

    expect(await api.settings.get('general.language')).toBe('zh')
    expect(await api.settings.get('general.defaultProvider')).toBeUndefined()
    expect(await api.settings.get('general.defaultModel')).toBeUndefined()
    expect(await api.settings.get(OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    expect((await api.runtimeEnv.list()).defaultEnvironmentId).toBe(IOS_SANDBOX_ENV_ID)
    expect(Object.fromEntries(mocks.settingsRows)).toEqual(before)
    expect(mocks.upsert).not.toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('IH-2 settings.set 与 runtimeEnv.setDefault 不写 ios-state，其他 JSON 字段原样保留', async () => {
    seedState(
      { 'general.language': 'en' },
      { sessions: [{ id: 'keep-session', title: 'untouched' }], customField: { keep: true } }
    )
    const api = await createApi()
    await flushMicrotasks()
    mocks.write.mockClear()
    const before = mocks.files.get(STATE_FILE)

    await api.settings.set({ key: 'general.theme', value: 'dark' })
    await api.runtimeEnv.setDefault('host')

    expect(mocks.write).not.toHaveBeenCalled()
    expect(mocks.files.get(STATE_FILE)).toBe(before)
    expect(JSON.parse(before!)).toMatchObject({
      sessions: [{ id: 'keep-session', title: 'untouched' }],
      customField: { keep: true }
    })
    expect(mocks.settingsRows.get('general.theme')).toBe('dark')
    expect(mocks.settingsRows.get(RUNTIME_KEY)).toBe(IOS_SANDBOX_ENV_ID)
  })

  it('IH-3 settings.set 在 durable 写未释放时零事件，成功后一次且 repo 已是新值', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const started = deferred<void>()
    const release = deferred<void>()
    mocks.upsert.mockImplementationOnce(async (key: string, value: string) => {
      started.resolve()
      await release.promise
      mocks.settingsRows.set(key, value)
    })

    const pending = api.settings.set({ key: 'general.theme', value: 'dark' })
    expect(currentStore().get('general.theme')).toBe('system')
    expect(currentStore().getOptimistic('general.theme')).toBe('dark')
    expect(await api.settings.get('general.theme')).toBe('system')
    expect(await api.settings.getAll()).toMatchObject({ 'general.theme': 'system' })
    await started.promise
    expect(events).toEqual([])
    expect(mocks.settingsRows.has('general.theme')).toBe(false)

    release.resolve()
    await expect(pending).resolves.toEqual({ success: true })

    expect(events).toEqual([{ type: 'settings.changed', keys: ['general.theme'] }])
    expect(mocks.settingsRows.get('general.theme')).toBe('dark')
    expect(currentStore().get('general.theme')).toBe('dark')
    expect(currentStore().getOptimistic('general.theme')).toBe('dark')
    off()
  })

  it('IH-3b v1 成功事件时 v2 已乐观但未落库：公开 get/getAll=v1；v2 失败不补发纠正事件', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const eventSnapshots: Array<{
      committed: string | undefined
      committedAll: string | undefined
      optimistic: string | undefined
      durable: string | undefined
    }> = []
    const off = api.events.subscribe((event) => {
      events.push(event)
      if (event.type === 'settings.changed') {
        eventSnapshots.push({
          committed: currentStore().get('general.theme'),
          committedAll: currentStore().getAll()['general.theme'],
          optimistic: currentStore().getOptimistic('general.theme'),
          durable: mocks.settingsRows.get('general.theme')
        })
      }
    })
    const firstStarted = deferred<void>()
    const releaseFirst = deferred<void>()
    const secondStarted = deferred<void>()
    const releaseSecond = deferred<void>()
    const failure = new Error('v2 durable write failed')
    mocks.upsert.mockImplementation(async (key: string, value: string) => {
      if (key !== 'general.theme') {
        mocks.settingsRows.set(key, value)
        return
      }
      if (value === 'v1') {
        firstStarted.resolve()
        await releaseFirst.promise
        mocks.settingsRows.set(key, value)
        return
      }
      if (value === 'v2') {
        secondStarted.resolve()
        await releaseSecond.promise
        throw failure
      }
      throw new Error(`Unexpected theme write: ${value}`)
    })

    const first = api.settings.set({ key: 'general.theme', value: 'v1' })
    const second = api.settings.set({ key: 'general.theme', value: 'v2' })
    const secondRejection = expect(second).rejects.toBe(failure)
    await firstStarted.promise
    expect(await api.settings.get('general.theme')).toBe('system')
    expect(await api.settings.getAll()).toMatchObject({ 'general.theme': 'system' })
    expect(currentStore().getOptimistic('general.theme')).toBe('v2')

    releaseFirst.resolve()
    await expect(first).resolves.toEqual({ success: true })
    await secondStarted.promise

    expect(events).toEqual([{ type: 'settings.changed', keys: ['general.theme'] }])
    expect(eventSnapshots).toEqual([
      { committed: 'v1', committedAll: 'v1', optimistic: 'v2', durable: 'v1' }
    ])
    expect(await api.settings.get('general.theme')).toBe('v1')
    expect(await api.settings.getAll()).toMatchObject({ 'general.theme': 'v1' })
    expect(currentStore().getOptimistic('general.theme')).toBe('v2')
    expect(mocks.settingsRows.get('general.theme')).toBe('v1')

    releaseSecond.resolve()
    await secondRejection

    expect(events).toEqual([{ type: 'settings.changed', keys: ['general.theme'] }])
    expect(await api.settings.get('general.theme')).toBe('v1')
    expect(await api.settings.getAll()).toMatchObject({ 'general.theme': 'v1' })
    expect(currentStore().getOptimistic('general.theme')).toBe('v1')
    expect(mocks.settingsRows.get('general.theme')).toBe('v1')
    off()
  })

  it('IH-4 settings.set 失败原样传播且零事件，后续成功写正常发一次', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const failure = new Error('ios settings durable write failed')
    mocks.upsert.mockRejectedValueOnce(failure)

    await expect(api.settings.set({ key: 'general.theme', value: 'broken' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect(await api.settings.get('general.theme')).toBe('system')

    await api.settings.set({ key: 'general.theme', value: 'dark' })
    expect(events).toEqual([{ type: 'settings.changed', keys: ['general.theme'] }])
    off()
  })

  it('IH-5 runtimeEnv.setDefault 的 set 与 remove 都 durable 成功后才发一次 onChanged', async () => {
    const api = await createApi()
    // init 已负责清理历史 legacy key；这里在本次公开调用前重新播种，单独观察 setDefault 的两笔写。
    mocks.settingsRows.set('general.defaultRuntimeEnv', 'legacy-env')
    currentStore().prime(Object.fromEntries(mocks.settingsRows))
    const onChanged = vi.fn()
    const off = api.runtimeEnv.onChanged(onChanged)
    const setStarted = deferred<void>()
    const releaseSet = deferred<void>()
    const removeStarted = deferred<void>()
    const releaseRemove = deferred<void>()
    mocks.upsert.mockImplementationOnce(async (key: string, value: string) => {
      setStarted.resolve()
      await releaseSet.promise
      mocks.settingsRows.set(key, value)
    })
    mocks.remove.mockImplementationOnce(async (key: string) => {
      removeStarted.resolve()
      await releaseRemove.promise
      mocks.settingsRows.delete(key)
    })

    const pending = api.runtimeEnv.setDefault('host')
    await setStarted.promise
    expect(onChanged).not.toHaveBeenCalled()

    releaseSet.resolve()
    await removeStarted.promise
    expect(onChanged).not.toHaveBeenCalled()
    expect(mocks.settingsRows.get(RUNTIME_KEY)).toBe(IOS_SANDBOX_ENV_ID)
    expect(mocks.settingsRows.get('general.defaultRuntimeEnv')).toBe('legacy-env')

    releaseRemove.resolve()
    await expect(pending).resolves.toEqual({ defaultEnvironmentId: IOS_SANDBOX_ENV_ID })
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(mocks.settingsRows.has('general.defaultRuntimeEnv')).toBe(false)
    off()
  })

  it('IH-6 runtimeEnv 的 set 失败时不执行 remove、零事件；后续成功不受影响', async () => {
    const api = await createApi()
    const onChanged = vi.fn()
    const off = api.runtimeEnv.onChanged(onChanged)
    const failure = new Error('runtime default set failed')
    mocks.upsert.mockRejectedValueOnce(failure)

    await expect(api.runtimeEnv.setDefault('host')).rejects.toBe(failure)
    expect(mocks.remove).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()

    await api.runtimeEnv.setDefault('host')
    expect(onChanged).toHaveBeenCalledTimes(1)
    off()
  })

  it('IH-7 runtimeEnv 的 remove 失败时零事件；后续 set/remove 成功才发一次', async () => {
    const api = await createApi()
    const onChanged = vi.fn()
    const off = api.runtimeEnv.onChanged(onChanged)
    const failure = new Error('legacy runtime key remove failed')
    mocks.remove.mockRejectedValueOnce(failure)

    await expect(api.runtimeEnv.setDefault('host')).rejects.toBe(failure)
    expect(onChanged).not.toHaveBeenCalled()

    await api.runtimeEnv.setDefault('host')
    expect(onChanged).toHaveBeenCalledTimes(1)
    off()
  })

  it('IH-8 语言与默认模型消费者读新 Store，而非旧 state.settings', async () => {
    mocks.settingsRows.set('general.language', 'en')
    mocks.settingsRows.set('general.defaultProvider', 'new-provider')
    mocks.settingsRows.set('general.defaultModel', 'new-model')
    seedState({
      'general.language': 'zh',
      'general.defaultProvider': 'legacy-provider',
      'general.defaultModel': 'legacy-model'
    })
    mocks.files.set(
      'ios-providers.json',
      JSON.stringify({
        providers: [
          {
            id: 'new-provider',
            name: 'New Provider',
            displayName: 'New Provider',
            apiKey: '',
            baseUrl: '',
            apiProtocol: 'openai-completions',
            metadata: '{}',
            isBuiltin: 0,
            isEnabled: 1,
            sortOrder: 0,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        models: [
          {
            id: 'new-provider:new-model',
            providerId: 'new-provider',
            modelId: 'new-model',
            isEnabled: 1,
            sortOrder: 0,
            capabilities: '{}'
          }
        ]
      })
    )

    const api = await createApi()
    const tools = await api.tools.list()
    const created = await api.session.create({ title: 'uses central settings' })

    expect(tools.find((tool) => tool.name === 'ask')?.label).toBe('Ask User')
    const init = await api.agent.init({ sessionId: created.id })
    expect(init.provider).toBe('new-provider')
    expect(init.model).toBe('new-model')
  })
})

describe('createIosWindowApi · OAuth device id 使用中央 Store', () => {
  it('IH-9 device id 同 tick 乐观可见且只写一次；durable 挂住仍复用，新 Store 重启读回', async () => {
    seedState({ [OAUTH_DEVICE_ID_KEY]: 'legacy-device-id' })
    const firstApi = await createApi()
    const durable = deferred<void>()
    mocks.upsert.mockImplementation(async (key: string, value: string) => {
      if (key === OAUTH_DEVICE_ID_KEY) await durable.promise
      mocks.settingsRows.set(key, value)
    })

    await expect(firstApi.provider.oauthLogin('kimi-coding')).resolves.toMatchObject({
      success: true
    })

    const generated = mocks.loginDeviceIds[0]
    expect(generated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(generated).not.toBe('legacy-device-id')
    expect(mocks.loginDeviceIds.slice(0, 2)).toEqual([generated, generated])
    expect(currentStore().get(OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    await vi.waitFor(() =>
      expect(currentStore().getOptimistic(OAUTH_DEVICE_ID_KEY)).toBe(generated)
    )
    expect(mocks.settingsRows.has(OAUTH_DEVICE_ID_KEY)).toBe(false)
    expect(deviceWriteCount()).toBe(1)

    durable.resolve()
    await vi.waitFor(() => expect(currentStore().get(OAUTH_DEVICE_ID_KEY)).toBe(generated))
    expect(mocks.settingsRows.get(OAUTH_DEVICE_ID_KEY)).toBe(generated)

    const secondApi = await createApi()
    await expect(secondApi.provider.oauthLogin('kimi-coding')).resolves.toMatchObject({
      success: true
    })

    expect(mocks.loginDeviceIds).toEqual([generated, generated, generated, generated])
    expect(currentStore().get(OAUTH_DEVICE_ID_KEY)).toBe(generated)
    expect(currentStore().getOptimistic(OAUTH_DEVICE_ID_KEY)).toBe(generated)
    expect(deviceWriteCount()).toBe(1)
  })

  it('IH-10 device id durable 写失败只记日志，不中断当前 OAuth flow，也不替换本次 id', async () => {
    const failure = new Error('device id write failed')
    mocks.upsert.mockRejectedValueOnce(failure)
    const api = await createApi()

    await expect(api.provider.oauthLogin('kimi-coding')).resolves.toMatchObject({ success: true })
    await flushMicrotasks()

    const used = mocks.loginDeviceIds[0]
    expect(mocks.loginDeviceIds).toEqual([used, used])
    const log = await api.appLog.tail(null)
    expect(log.text).toContain('oauth-device-id')
    expect(log.text).toContain('Unable to persist the OAuth installation ID.')
  })

  it('IH-11 durable 失败结算后同 host 再次登录复用首个 id 并重试写', async () => {
    mocks.upsert.mockRejectedValueOnce(new Error('first device id write failed'))
    const api = await createApi()
    await api.provider.oauthLogin('kimi-coding')
    await flushMicrotasks()
    const generated = mocks.loginDeviceIds[0]
    expect(currentStore().get(OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    expect(currentStore().getOptimistic(OAUTH_DEVICE_ID_KEY)).toBeUndefined()

    await api.provider.oauthLogin('kimi-coding')
    await vi.waitFor(() => expect(currentStore().get(OAUTH_DEVICE_ID_KEY)).toBe(generated))

    expect(mocks.loginDeviceIds).toEqual([generated, generated, generated, generated])
    expect(deviceWriteCount()).toBe(2)
    expect(mocks.settingsRows.get(OAUTH_DEVICE_ID_KEY)).toBe(generated)
  })
})
