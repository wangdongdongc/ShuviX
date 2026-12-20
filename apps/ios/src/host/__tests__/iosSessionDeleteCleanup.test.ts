/**
 * iOS 会话删除清理与并发状态写（preview）：
 *
 *   - DEL-CLEAN-01 A 行与运行时已删、最终清理 pending/辅助元数据的 ios-state.json 写被按内容谓词暂停时：
 *     markUnread(B)、grantAcl(B)、provider 确认写都可在内存中先看到并最终成功；恢复后删除与这些写入均成功，
 *     B 的未读/ACL/provider 在内存、磁盘、整页 reload 后保留，A 的未读/ACL 已清。
 *   - DEL-CLEAN-02 最小 pending 写成功后公开状态才更新；暂停期间 markUnread/ACL 不覆盖 pending；
 *     pending 写失败时删除拒绝、不清行/未读/ACL、不暴露 pending、解除封存并可重试，期间并发 B 写入保留；
 *     providers/models/ACL/未读不被迁移，reload 一致。
 */
import type { SessionHost } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  STATE_FILE,
  flushMicrotasks,
  isSettled,
  makeState,
  parseStateText,
  readSessionsFile,
  writeStateFile
} from './support/iosProjectFixtures'
import { deferred } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const storageNames = new Set<string>()
  const sessionDeletes: string[] = []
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
    storageNames,
    sessionDeletes,
    hosts,
    driver,
    client,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
    reset() {
      files.clear()
      storageNames.clear()
      sessionDeletes.length = 0
      hosts.length = 0
      status = { phase: 'idle' }
      this.read.mockReset()
      this.write.mockReset()
      this.idebOpen.mockReset()
      this.idebDelete.mockReset()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      this.idebOpen.mockImplementation(async (name: string) => {
        storageNames.add(name)
        return {}
      })
      this.idebDelete.mockImplementation(async (name: string) => {
        storageNames.delete(name)
      })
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
      const originalDelete = host.delete.bind(host)
      vi.spyOn(host, 'delete').mockImplementation(async (sessionId: string) => {
        mocks.sessionDeletes.push(sessionId)
        await originalDelete(sessionId)
      })
      return host
    })
  }
})

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function settle(): Promise<void> {
  await flushMicrotasks()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushMicrotasks()
}

function rawState(): Record<string, unknown> {
  const parsed = parseStateText(mocks.files.get(STATE_FILE))
  if (!parsed) throw new Error('missing state file')
  return parsed
}

function pendingRecords(text: string | undefined): Array<Record<string, unknown>> {
  const parsed = parseStateText(text) ?? {}
  const pending = parsed.pendingSessionDeletions
  return Array.isArray(pending) ? (pending as Array<Record<string, unknown>>) : []
}

function snapshotHasPendingFor(text: string, sessionId: string): boolean {
  return pendingRecords(text).some(
    (record) => Array.isArray(record.sessionIds) && record.sessionIds.includes(sessionId)
  )
}

async function seedApiWithTwoSessions(): Promise<{
  api: ShuviXAPI
  a: string
  b: string
  providerId: string
  modelId: string
}> {
  writeStateFile(
    mocks.files,
    makeState({
      sessions: [],
      unreadSessionIds: [],
      aclEntries: []
    })
  )
  const api = await createApi()
  const a = (await api.session.create({ title: 'A' })).id
  const b = (await api.session.create({ title: 'B' })).id
  await api.session.markUnread(a)
  await expect(
    api.session.grantAcl({ id: a, target: '/granted/a', access: 'read' })
  ).resolves.toMatchObject({ success: true })
  const provider = await api.provider.add({
    name: 'Custom Provider',
    baseUrl: '/old/base',
    apiKey: 'test-key',
    apiProtocol: 'openai-completions'
  })
  const model = await api.provider.addModel({
    providerId: provider.id,
    modelId: 'custom-model'
  })
  expect(model.success).toBe(true)
  return { api, a, b, providerId: provider.id, modelId: `custom-model` }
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

describe('iOS session delete cleanup · concurrent state writes (preview)', () => {
  it('DEL-CLEAN-01 暂停最终清理写期间 B 写入成功且不被清掉；恢复后 A 清理完成、B 保留并 reload 一致', async () => {
    const { api, a, b, providerId } = await seedApiWithTwoSessions()
    const appEvents: Array<{ type?: string; sessionId?: string }> = []
    const offEvents = api.events.subscribe((event) => {
      appEvents.push(event as unknown as { type?: string; sessionId?: string })
    })
    const baseWrite = mocks.write.getMockImplementation()!
    const pausedStarted = deferred<void>()
    const pauseRelease = deferred<void>()
    let paused = false

    // 按内容谓词只暂停“最终清理 pending/辅助元数据”的写：快照里不再包含 A 的 pending 记录
    let pauseOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && pauseOnce && !snapshotHasPendingFor(text, a) && !paused) {
        paused = true
        pausedStarted.resolve()
        await pauseRelease.promise
      }
      await baseWrite(path, text)
    })

    const deleting = api.session.delete(a)
    await pausedStarted.promise
    expect(await isSettled(deleting)).toBe(false)

    // A 行与运行时已删；磁盘仍保留暂停前的 pending/辅助状态
    expect(await api.session.getById(a)).toBeNull()
    expect(readSessionsFile(mocks.files).some((row) => row.id === a)).toBe(false)
    expect(mocks.sessionDeletes).toEqual([a])
    expect(snapshotHasPendingFor(mocks.files.get(STATE_FILE) ?? '', a)).toBe(true)

    // 暂停期间发起 B 的未读 / ACL / provider 确认写；state 草稿未确认前不可见/不落盘
    const beforePendingEvents = appEvents.length
    const marking = api.session.markUnread(b)
    const granting = api.session.grantAcl({
      id: b,
      target: '/granted/b',
      access: 'write'
    })
    const providerUpdating = api.provider.updateConfig({
      id: providerId,
      baseUrl: '/new/base'
    })
    await settle()
    expect(Object.keys(await api.session.unread())).not.toContain(b)
    expect(
      (await api.session.listAcl(b)).some(
        (entry) => entry.target === '/granted/b' && entry.access === 'write'
      )
    ).toBe(false)
    expect(
      appEvents
        .slice(beforePendingEvents)
        .filter((event) => event.type === 'session.configChanged' && event.sessionId === b)
    ).toEqual([])
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    // 最终清理写释放前，排队写不会落盘覆盖暂停中的快照
    const pausedSnapshot = parseStateText(mocks.files.get(STATE_FILE))
    expect(pausedSnapshot?.unreadSessionIds).not.toContain(b)
    expect(
      ((pausedSnapshot?.aclEntries as Array<{ sessionId?: string; target?: string }>) ?? []).some(
        (entry) => entry.sessionId === b && entry.target === '/granted/b'
      )
    ).toBe(false)

    pauseRelease.resolve()
    await expect(deleting).resolves.toEqual({ success: true })
    await expect(marking).resolves.toEqual({ success: true })
    await expect(granting).resolves.toMatchObject({ success: true })
    expect(
      appEvents.filter((event) => event.type === 'session.configChanged' && event.sessionId === b)
    ).toHaveLength(1)
    offEvents()

    const after = rawState()
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(after.unreadSessionIds).toEqual([b])
    expect(
      (after.aclEntries as Array<{ sessionId: string; target: string }>).some(
        (entry) => entry.sessionId === a
      )
    ).toBe(false)
    expect(
      (after.aclEntries as Array<{ sessionId: string; target: string }>).some(
        (entry) => entry.sessionId === b && entry.target === '/granted/b'
      )
    ).toBe(true)
    expect(after).not.toHaveProperty('providers')
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    expect(Object.keys(await api.session.unread())).toEqual([b])
    expect(await api.session.listAcl(a)).toEqual([])
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(true)

    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.session.getById(a)).toBeNull()
    expect(Object.keys(await reloaded.session.unread())).toEqual([b])
    expect((await reloaded.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      true
    )
    expect(await reloaded.session.listAcl(a)).toEqual([])
    expect((await reloaded.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    expect(rawState().pendingSessionDeletions).toBeUndefined()
  })

  it('DEL-CLEAN-02 暂停最小 pending 写：写入成功前不公开 pending、期间 B 写入不覆盖 pending；恢复后两者保留', async () => {
    const { api, a, b, providerId } = await seedApiWithTwoSessions()
    const appEvents: Array<{ type?: string; sessionId?: string }> = []
    const offEvents = api.events.subscribe((event) => {
      appEvents.push(event as unknown as { type?: string; sessionId?: string })
    })
    const baseWrite = mocks.write.getMockImplementation()!
    const pendingStarted = deferred<void>()
    const pendingRelease = deferred<void>()
    let paused = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && !paused && snapshotHasPendingFor(text, a)) {
        paused = true
        pendingStarted.resolve()
        await pendingRelease.promise
      }
      await baseWrite(path, text)
    })
    const diskBeforeDelete = mocks.files.get(STATE_FILE)

    const deleting = api.session.delete(a)
    await pendingStarted.promise
    expect(await isSettled(deleting)).toBe(false)
    // pending 写成功前：磁盘无 pending，行仍在，A 尚未清理
    expect(snapshotHasPendingFor(mocks.files.get(STATE_FILE) ?? '', a)).toBe(false)
    expect(readSessionsFile(mocks.files).some((row) => row.id === a)).toBe(true)
    expect(await api.session.getById(a)).not.toBeNull()
    expect(mocks.sessionDeletes).toEqual([])

    const beforePendingEvents = appEvents.length
    const marking = api.session.markUnread(b)
    const granting = api.session.grantAcl({
      id: b,
      target: '/granted/b',
      access: 'read'
    })
    const providerUpdating = api.provider.updateConfig({
      id: providerId,
      baseUrl: '/new/base'
    })
    await settle()
    expect(Object.keys(await api.session.unread())).not.toContain(b)
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      false
    )
    expect(
      appEvents
        .slice(beforePendingEvents)
        .filter((event) => event.type === 'session.configChanged' && event.sessionId === b)
    ).toEqual([])
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    // 写入仍排队，磁盘尚未被 B 写入覆盖
    expect(mocks.files.get(STATE_FILE)).toBe(diskBeforeDelete)

    pendingRelease.resolve()
    await expect(deleting).resolves.toEqual({ success: true })
    await expect(marking).resolves.toEqual({ success: true })
    await expect(granting).resolves.toMatchObject({ success: true })
    await expect(providerUpdating).resolves.toEqual({ success: true })

    const after = rawState()
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(after.unreadSessionIds).toEqual([b])
    expect(
      (after.aclEntries as Array<{ sessionId: string }>).some((entry) => entry.sessionId === a)
    ).toBe(false)
    expect(
      (after.aclEntries as Array<{ sessionId: string }>).some((entry) => entry.sessionId === b)
    ).toBe(true)
    expect(readSessionsFile(mocks.files).map((row) => row.id)).not.toContain(a)
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toContain(b)
    expect(after).not.toHaveProperty('providers')
    expect(after).not.toHaveProperty('models')
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    expect(
      (await api.provider.listModels(providerId)).some((model) => model.modelId === 'custom-model')
    ).toBe(true)
  })

  it('DEL-CLEAN-02b pending 写失败：删除拒绝、不清行/未读/ACL、不暴露 pending、可重试且 B 并发写保留', async () => {
    const { api, a, b, providerId } = await seedApiWithTwoSessions()
    const appEvents: Array<{ type?: string; sessionId?: string }> = []
    const offEvents = api.events.subscribe((event) => {
      appEvents.push(event as unknown as { type?: string; sessionId?: string })
    })
    const baseWrite = mocks.write.getMockImplementation()!
    const pendingStarted = deferred<void>()
    const pendingGate = deferred<void>()
    let holdNextPending = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdNextPending && snapshotHasPendingFor(text, a)) {
        holdNextPending = false
        pendingStarted.resolve()
        await pendingGate.promise
      }
      await baseWrite(path, text)
    })
    const originalSessions = readSessionsFile(mocks.files)
    const originalState = rawState()

    const deleting = api.session.delete(a)
    await pendingStarted.promise
    expect(await isSettled(deleting)).toBe(false)
    const diskAtPause = mocks.files.get(STATE_FILE)

    const beforePendingEvents = appEvents.length
    const marking = api.session.markUnread(b)
    const granting = api.session.grantAcl({
      id: b,
      target: '/granted/b',
      access: 'read'
    })
    const providerUpdating = api.provider.updateConfig({
      id: providerId,
      baseUrl: '/new/base'
    })
    await settle()
    expect(Object.keys(await api.session.unread())).not.toContain(b)
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      false
    )
    expect(
      appEvents
        .slice(beforePendingEvents)
        .filter((event) => event.type === 'session.configChanged' && event.sessionId === b)
    ).toEqual([])
    expect(mocks.files.get(STATE_FILE)).toBe(diskAtPause)
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')

    const failure = new Error('pending write failed')
    pendingGate.reject(failure)
    await expect(deleting).rejects.toBe(failure)
    await expect(marking).resolves.toEqual({ success: true })
    await expect(granting).resolves.toMatchObject({ success: true })
    await expect(providerUpdating).resolves.toEqual({ success: true })

    // 失败后：A 行/未读/ACL 保留，pending 不暴露，封存解除可重试
    expect(await api.session.getById(a)).not.toBeNull()
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual(
      originalSessions.map((row) => row.id)
    )
    expect(mocks.sessionDeletes).toEqual([])
    const failedState = rawState()
    expect(failedState.pendingSessionDeletions).toBeUndefined()
    expect(failedState.unreadSessionIds).toEqual(expect.arrayContaining([a, b]))
    expect(
      (failedState.aclEntries as Array<{ sessionId: string }>).some(
        (entry) => entry.sessionId === a
      )
    ).toBe(true)
    expect(
      (failedState.aclEntries as Array<{ sessionId: string }>).some(
        (entry) => entry.sessionId === b
      )
    ).toBe(true)
    expect(failedState).not.toHaveProperty('providers')
    expect(failedState).not.toHaveProperty('models')
    expect(originalState).not.toHaveProperty('providers')
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    expect(
      (await api.provider.listModels(providerId)).some((model) => model.modelId === 'custom-model')
    ).toBe(true)
    expect(JSON.stringify(readSessionsFile(mocks.files).map((row) => row.id))).not.toContain(
      'custom-model'
    )
    // 封存已释放：A 可以再次修改
    await expect(api.session.updateTitle({ id: a, title: 'A retryable' })).resolves.toEqual({
      success: true
    })

    // 重试删除成功，B 的并发写入保留
    await expect(api.session.delete(a)).resolves.toEqual({ success: true })
    expect(await api.session.getById(a)).toBeNull()
    expect(mocks.sessionDeletes).toEqual([a])
    const after = rawState()
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(after.unreadSessionIds).toEqual([b])
    expect(
      (after.aclEntries as Array<{ sessionId: string }>).every((entry) => entry.sessionId !== a)
    ).toBe(true)
    expect(
      (after.aclEntries as Array<{ sessionId: string }>).some((entry) => entry.sessionId === b)
    ).toBe(true)
    expect(
      (after.aclEntries as Array<{ sessionId: string }>).some(
        (entry) => entry.sessionId === b && (entry as { target?: string }).target === '/granted/b'
      )
    ).toBe(true)
    expect(after).not.toHaveProperty('providers')
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual([b])

    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.session.getById(a)).toBeNull()
    expect(Object.keys(await reloaded.session.unread())).toEqual([b])
    expect((await reloaded.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      true
    )
    expect((await reloaded.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    expect(
      (await reloaded.provider.listModels(providerId)).some(
        (model) => model.modelId === 'custom-model'
      )
    ).toBe(true)
    expect(rawState().pendingSessionDeletions).toBeUndefined()
  })

  it('I5a-UNREAD-01 挂起/失败的 markUnread/markRead/markAllRead 不发布不落盘；失败项不夹带、同参重试真实落盘并重开可见；并发按调用序', async () => {
    const { api, a, b } = await seedApiWithTwoSessions()
    const baseWrite = mocks.write.getMockImplementation()!
    const appEvents: Array<{ type?: string; sessionId?: string }> = []
    const offEvents = api.events.subscribe((event) => {
      appEvents.push(event as unknown as { type?: string; sessionId?: string })
    })

    const failStarted = deferred<void>()
    const failGate = deferred<void>()
    let hold = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && hold) {
        hold = false
        failStarted.resolve()
        await failGate.promise
        throw new Error('unread write failed')
      }
      await baseWrite(path, text)
    })
    const failingUnread = api.session.markUnread(b)
    await failStarted.promise
    expect(await isSettled(failingUnread)).toBe(false)
    expect(Object.keys(await api.session.unread())).not.toContain(b)
    expect(rawState().unreadSessionIds).not.toContain(b)
    expect(appEvents.filter((event) => event.type === 'session.configChanged')).toEqual([])
    failGate.reject(new Error('unread write failed'))
    await expect(failingUnread).resolves.toEqual({ success: false })
    expect(Object.keys(await api.session.unread())).not.toContain(b)
    expect(rawState().unreadSessionIds).not.toContain(b)

    mocks.write.mockImplementation(baseWrite)
    const c = (await api.session.create({ title: 'C-unread' })).id
    await expect(api.session.markUnread(c)).resolves.toEqual({ success: true })
    expect(Object.keys(await api.session.unread()).sort()).toEqual([a, c].sort())
    expect(rawState().unreadSessionIds).toEqual([a, c])
    await expect(api.session.markUnread(b)).resolves.toEqual({ success: true })
    expect(rawState().unreadSessionIds).toEqual([a, c, b])

    const readStarted = deferred<void>()
    const readGate = deferred<void>()
    let holdRead = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdRead) {
        holdRead = false
        readStarted.resolve()
        await readGate.promise
        throw new Error('read write failed')
      }
      await baseWrite(path, text)
    })
    const failingRead = api.session.markRead(a)
    await readStarted.promise
    expect(Object.keys(await api.session.unread())).toContain(a)
    expect(rawState().unreadSessionIds).toContain(a)
    readGate.reject(new Error('read write failed'))
    await expect(failingRead).resolves.toEqual({ success: false })
    expect(Object.keys(await api.session.unread())).toContain(a)
    expect(rawState().unreadSessionIds).toContain(a)
    mocks.write.mockImplementation(baseWrite)
    await expect(api.session.markRead(a)).resolves.toEqual({ success: true })
    expect(Object.keys(await api.session.unread()).sort()).toEqual([c, b].sort())
    expect(rawState().unreadSessionIds).toEqual([c, b])

    const allStarted = deferred<void>()
    const allGate = deferred<void>()
    let holdAll = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdAll) {
        holdAll = false
        allStarted.resolve()
        await allGate.promise
        throw new Error('all read write failed')
      }
      await baseWrite(path, text)
    })
    const failingAllRead = api.session.markAllRead()
    await allStarted.promise
    expect(Object.keys(await api.session.unread()).sort()).toEqual([c, b].sort())
    expect(rawState().unreadSessionIds).toEqual([c, b])
    allGate.reject(new Error('all read write failed'))
    await expect(failingAllRead).resolves.toEqual({ success: false })
    expect(Object.keys(await api.session.unread()).sort()).toEqual([c, b].sort())
    expect(rawState().unreadSessionIds).toEqual([c, b])
    mocks.write.mockImplementation(baseWrite)
    await expect(api.session.markAllRead()).resolves.toEqual({ success: true })
    expect(Object.keys(await api.session.unread())).toEqual([])
    expect(rawState().unreadSessionIds).toEqual([])

    const snapshots: string[] = []
    const orderStarted = deferred<void>()
    const orderGate = deferred<void>()
    let holdOrder = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE) {
        snapshots.push(text)
        if (holdOrder) {
          holdOrder = false
          orderStarted.resolve()
          await orderGate.promise
        }
      }
      await baseWrite(path, text)
    })
    const p1 = api.session.markUnread(a)
    await orderStarted.promise
    const p2 = api.session.markUnread(b)
    const p3 = api.session.markRead(a)
    expect(Object.keys(await api.session.unread())).toEqual([])
    expect(rawState().unreadSessionIds).toEqual([])
    orderGate.resolve()
    await expect(p1).resolves.toEqual({ success: true })
    await expect(p2).resolves.toEqual({ success: true })
    await expect(p3).resolves.toEqual({ success: true })
    expect(
      snapshots.map((text) => (parseStateText(text)?.unreadSessionIds as string[]) ?? [])
    ).toEqual([[a], [a, b], [b]])
    expect(Object.keys(await api.session.unread())).toEqual([b])
    expect(rawState().unreadSessionIds).toEqual([b])
    expect(appEvents.filter((event) => event.type === 'session.configChanged')).toEqual([])
    offEvents()

    vi.resetModules()
    const reloaded = await createApi()
    expect(Object.keys(await reloaded.session.unread())).toEqual([b])
  })

  it('I5b-ACL-01 grant/setAclAccess/removeAclEntry 挂起/失败均不发布不落盘；保留已有确认授权；重试真实落盘', async () => {
    const { api, a, b } = await seedApiWithTwoSessions()
    const baseWrite = mocks.write.getMockImplementation()!
    const appEvents: Array<{ type?: string; sessionId?: string }> = []
    const offEvents = api.events.subscribe((event) => {
      appEvents.push(event as unknown as { type?: string; sessionId?: string })
    })
    const configEventsFor = (sessionId: string) =>
      appEvents.filter(
        (event) => event.type === 'session.configChanged' && event.sessionId === sessionId
      )

    const grantStarted = deferred<void>()
    const grantGate = deferred<void>()
    let holdGrant = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdGrant) {
        holdGrant = false
        grantStarted.resolve()
        await grantGate.promise
        throw new Error('grant write failed')
      }
      await baseWrite(path, text)
    })
    const failingGrant = api.session.grantAcl({ id: b, target: '/granted/b', access: 'read' })
    await grantStarted.promise
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      false
    )
    expect(configEventsFor(b)).toEqual([])
    expect(
      (rawState().aclEntries as Array<{ sessionId: string; target?: string }>).some(
        (entry) => entry.sessionId === b && entry.target === '/granted/b'
      )
    ).toBe(false)
    grantGate.reject(new Error('grant write failed'))
    await expect(failingGrant).resolves.toMatchObject({ success: false, entry: null })
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      false
    )
    expect(configEventsFor(b)).toEqual([])
    expect((await api.session.listAcl(a)).some((entry) => entry.target === '/granted/a')).toBe(true)
    expect(
      (rawState().aclEntries as Array<{ sessionId: string }>).some((entry) => entry.sessionId === a)
    ).toBe(true)

    mocks.write.mockImplementation(baseWrite)
    await expect(api.session.markUnread(b)).resolves.toEqual({ success: true })
    expect(rawState().unreadSessionIds).toContain(b)
    expect(
      (rawState().aclEntries as Array<{ sessionId: string; target?: string }>).some(
        (entry) => entry.sessionId === b && entry.target === '/granted/b'
      )
    ).toBe(false)

    await expect(
      api.session.grantAcl({ id: b, target: '/granted/b', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    const granted = (await api.session.listAcl(b)).find((entry) => entry.target === '/granted/b')
    expect(granted).toMatchObject({ access: 'read', source: 'user' })
    expect(
      (rawState().aclEntries as Array<{ sessionId: string; target?: string }>).some(
        (entry) => entry.sessionId === b && entry.target === '/granted/b'
      )
    ).toBe(true)
    expect(configEventsFor(b)).toHaveLength(1)

    const modifyStarted = deferred<void>()
    const modifyGate = deferred<void>()
    let holdModify = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdModify) {
        holdModify = false
        modifyStarted.resolve()
        await modifyGate.promise
        throw new Error('modify write failed')
      }
      await baseWrite(path, text)
    })
    const failingModify = api.session.setAclAccess({
      id: b,
      entryId: granted!.id,
      access: 'write'
    })
    await modifyStarted.promise
    expect((await api.session.listAcl(b)).find((entry) => entry.id === granted!.id)?.access).toBe(
      'read'
    )
    expect(
      (rawState().aclEntries as Array<{ id: string; access?: string }>).find(
        (entry) => entry.id === granted!.id
      )?.access
    ).toBe('read')
    modifyGate.reject(new Error('modify write failed'))
    await expect(failingModify).resolves.toEqual({ success: false })
    expect((await api.session.listAcl(b)).find((entry) => entry.id === granted!.id)?.access).toBe(
      'read'
    )
    expect(configEventsFor(b)).toHaveLength(1)
    mocks.write.mockImplementation(baseWrite)
    await expect(
      api.session.setAclAccess({ id: b, entryId: granted!.id, access: 'write' })
    ).resolves.toEqual({ success: true })
    expect((await api.session.listAcl(b)).find((entry) => entry.id === granted!.id)?.access).toBe(
      'write'
    )
    expect(
      (rawState().aclEntries as Array<{ id: string; access?: string }>).find(
        (entry) => entry.id === granted!.id
      )?.access
    ).toBe('write')
    expect(configEventsFor(b)).toHaveLength(2)

    const removeStarted = deferred<void>()
    const removeGate = deferred<void>()
    let holdRemove = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdRemove) {
        holdRemove = false
        removeStarted.resolve()
        await removeGate.promise
        throw new Error('remove write failed')
      }
      await baseWrite(path, text)
    })
    const failingRemove = api.session.removeAclEntry({ id: b, entryId: granted!.id })
    await removeStarted.promise
    expect((await api.session.listAcl(b)).some((entry) => entry.id === granted!.id)).toBe(true)
    expect(
      (rawState().aclEntries as Array<{ id: string }>).some((entry) => entry.id === granted!.id)
    ).toBe(true)
    removeGate.reject(new Error('remove write failed'))
    await expect(failingRemove).resolves.toEqual({ success: false })
    expect((await api.session.listAcl(b)).some((entry) => entry.id === granted!.id)).toBe(true)
    expect(configEventsFor(b)).toHaveLength(2)
    mocks.write.mockImplementation(baseWrite)
    await expect(api.session.removeAclEntry({ id: b, entryId: granted!.id })).resolves.toEqual({
      success: true
    })
    expect((await api.session.listAcl(b)).some((entry) => entry.id === granted!.id)).toBe(false)
    expect(
      (rawState().aclEntries as Array<{ id: string }>).some((entry) => entry.id === granted!.id)
    ).toBe(false)
    expect(configEventsFor(b)).toHaveLength(3)
    offEvents()

    vi.resetModules()
    const reloaded = await createApi()
    expect((await reloaded.session.listAcl(a)).some((entry) => entry.target === '/granted/a')).toBe(
      true
    )
    expect((await reloaded.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(
      false
    )
    expect(Object.keys(await reloaded.session.unread())).toContain(b)
  })

  it('I5b-ACL-02 legacy 三键待清时 ACL/unread 成功写保留三键并发布 confirmed；失败不丢旧键且不假成功', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [],
        unreadSessionIds: [],
        aclEntries: [],
        unknownField: { keep: 'legacy' }
      })
    )
    const baseWrite = mocks.write.getMockImplementation()!
    let failCleanup = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failCleanup && !text.includes('"providers"')) {
        failCleanup = false
        throw new Error('init cleanup failed')
      }
      await baseWrite(path, text)
    })
    const api = await createApi()
    expect(rawState().providers).toEqual([])
    expect(rawState().models).toEqual([])
    expect(rawState().oauthRecords).toEqual({})
    mocks.write.mockImplementation(baseWrite)

    const appEvents: Array<{ type?: string; sessionId?: string }> = []
    const offEvents = api.events.subscribe((event) => {
      appEvents.push(event as unknown as { type?: string; sessionId?: string })
    })
    const s = (await api.session.create({ title: 'legacy-carrier' })).id
    await expect(
      api.session.grantAcl({ id: s, target: '/granted/legacy', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(api.session.markUnread(s)).resolves.toEqual({ success: true })
    const after = rawState()
    expect(after.providers).toEqual([])
    expect(after.models).toEqual([])
    expect(after.oauthRecords).toEqual({})
    expect(after.unreadSessionIds).toContain(s)
    expect(
      (after.aclEntries as Array<{ sessionId: string; target?: string }>).some(
        (entry) => entry.sessionId === s && entry.target === '/granted/legacy'
      )
    ).toBe(true)
    expect(Object.keys(await api.session.unread())).toContain(s)
    expect((await api.session.listAcl(s)).some((entry) => entry.target === '/granted/legacy')).toBe(
      true
    )
    expect(
      appEvents.filter((event) => event.type === 'session.configChanged' && event.sessionId === s)
    ).toHaveLength(1)

    const beforeFailure = mocks.files.get(STATE_FILE)!
    const s2 = (await api.session.create({ title: 'legacy-carrier-fail' })).id
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE) throw new Error('state write failed')
      await baseWrite(path, text)
    })
    await expect(
      api.session.grantAcl({ id: s2, target: '/granted/legacy-fail', access: 'read' })
    ).resolves.toMatchObject({ success: false, entry: null })
    await expect(api.session.markUnread(s2)).resolves.toEqual({ success: false })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    expect(rawState().providers).toEqual([])
    expect(rawState().models).toEqual([])
    expect(rawState().oauthRecords).toEqual({})
    expect(rawState().unreadSessionIds).not.toContain(s2)
    expect(Object.keys(await api.session.unread())).not.toContain(s2)
    expect(
      (await api.session.listAcl(s2)).some((entry) => entry.target === '/granted/legacy-fail')
    ).toBe(false)
    expect(
      appEvents.filter((event) => event.type === 'session.configChanged' && event.sessionId === s2)
    ).toEqual([])
    offEvents()
  })
})
