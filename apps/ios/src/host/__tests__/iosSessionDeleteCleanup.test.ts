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

    // 暂停期间发起 B 的未读 / ACL / provider 确认写，内存先可见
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
    expect(Object.keys(await api.session.unread())).toContain(b)
    expect(
      (await api.session.listAcl(b)).some(
        (entry) => entry.target === '/granted/b' && entry.access === 'write'
      )
    ).toBe(true)
    expect((await api.provider.getById(providerId))?.baseUrl).toBe('/new/base')
    // 最终清理写释放前，排队写不会落盘覆盖暂停中的快照
    expect(parseStateText(mocks.files.get(STATE_FILE))?.unreadSessionIds).not.toContain(b)

    pauseRelease.resolve()
    await expect(deleting).resolves.toEqual({ success: true })
    await expect(marking).resolves.toEqual({ success: true })
    await expect(granting).resolves.toMatchObject({ success: true })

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
    expect(
      (after.providers as Array<{ id: string; baseUrl: string }>).find(
        (provider) => provider.id === providerId
      )?.baseUrl
    ).toBe('/new/base')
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
    expect(Object.keys(await api.session.unread())).toContain(b)
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(true)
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
    expect(rawState().providers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: providerId, baseUrl: '/new/base' })])
    )
    expect(rawState().models).toEqual(
      expect.arrayContaining([expect.objectContaining({ modelId: 'custom-model' })])
    )
  })

  it('DEL-CLEAN-02b pending 写失败：删除拒绝、不清行/未读/ACL、不暴露 pending、可重试且 B 并发写保留', async () => {
    const { api, a, b, providerId } = await seedApiWithTwoSessions()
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
    expect(Object.keys(await api.session.unread())).toContain(b)
    expect((await api.session.listAcl(b)).some((entry) => entry.target === '/granted/b')).toBe(true)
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
    expect(
      (failedState.providers as Array<{ id: string; baseUrl: string }>).find(
        (provider) => provider.id === providerId
      )?.baseUrl
    ).toBe('/new/base')
    expect(
      (failedState.models as Array<{ modelId: string }>).some(
        (model) => model.modelId === 'custom-model'
      )
    ).toBe(true)
    // 旧 providers/models/ACL 未被迁移：仍保留在 ios-state.json，且没有写进 sessions 文件
    expect(originalState.providers).toBeDefined()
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
    expect(
      (after.providers as Array<{ id: string; baseUrl: string }>).find(
        (provider) => provider.id === providerId
      )?.baseUrl
    ).toBe('/new/base')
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
})
