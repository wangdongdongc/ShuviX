import type { Project } from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { IOS_HOST_CAPABILITIES } from '@shuvix/chat-protocol/hostCapabilities'
import { KNOWLEDGE_BUILTIN_PROJECT_ID, KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { describe, expect, it, beforeEach, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  PROJECTS_FILE,
  SESSIONS_FILE,
  STATE_FILE,
  captureProjectSnapshot,
  isSettled,
  makeAclEntry,
  makeProject,
  makeSession,
  makeState,
  parseStateText,
  projectPathInFile,
  readProjectsFile,
  readStateFile,
  readSessionsFile,
  sessionsStateSession,
  sessionsStateSessionProjectId,
  sessionsStateSessionProjectIdCount,
  sessionsStateSessionWorkingDirectory,
  subscribeProjectChanges,
  publicSettingsParams,
  unsupportedProjectParams,
  writeProjectsFile,
  writeStateFile
} from './support/iosProjectFixtures'
import { deferred } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const storageNames = new Set<string>()
  const storageDeletes: string[] = []
  const sessionDeletes: string[] = []
  let failDeleteId: string | undefined
  let failDeleteError: Error | undefined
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
    native: false,
    files,
    storageNames,
    storageDeletes,
    sessionDeletes,
    hosts: [] as unknown[],
    afterDelete: undefined as undefined | ((sessionId: string) => Promise<void> | void),
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
    driver,
    setDeleteFailure(sessionId: string, error: Error) {
      failDeleteId = sessionId
      failDeleteError = error
    },
    consumeDeleteFailure(sessionId: string): Error | undefined {
      if (failDeleteId !== sessionId) return undefined
      const error = failDeleteError ?? new Error('session delete failed')
      failDeleteId = undefined
      failDeleteError = undefined
      return error
    },
    reset() {
      files.clear()
      storageNames.clear()
      storageDeletes.length = 0
      sessionDeletes.length = 0
      this.hosts.length = 0
      this.afterDelete = undefined
      this.native = false
      failDeleteId = undefined
      failDeleteError = undefined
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
        storageDeletes.push(name)
        storageNames.delete(name)
      })
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: mocks.idebOpen,
    delete: mocks.idebDelete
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

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      // 本文件不测内置模型播种；空目录避免 init 触发无关的 ios-state 写。
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    }),
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      const originalDelete = host.delete.bind(host)
      vi.spyOn(host, 'delete').mockImplementation(async (sessionId: string) => {
        mocks.sessionDeletes.push(sessionId)
        const failure = mocks.consumeDeleteFailure(sessionId)
        if (failure) throw failure
        await originalDelete(sessionId)
        await mocks.afterDelete?.(sessionId)
      })
      return host
    })
  }
})

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function projectEvents(events: AppEvent[]): AppEvent[] {
  return events.filter((event) => event.type === 'project.changed')
}

beforeEach(() => {
  vi.resetModules()
  mocks.reset()
})

const parsedSessionsText = (text: string): Array<Record<string, any>> => {
  try {
    const parsed = JSON.parse(text) as unknown
    return Array.isArray(parsed) ? (parsed as Array<Record<string, any>>) : []
  } catch {
    return []
  }
}

describe('iOS project · preview JSON 表面与默认值', () => {
  it('PV-01 空库返回空列表/null，knownFields 仅 systemPrompt；app.capabilities 为 iOS 能力矩阵', async () => {
    const api = await createApi()

    await expect(api.project.list()).resolves.toEqual([])
    await expect(api.project.listArchived()).resolves.toEqual([])
    await expect(api.project.getById('missing')).resolves.toBeNull()

    const fields = await api.project.getKnownFields()
    expect(Object.keys(fields)).toEqual(['systemPrompt'])
    for (const meta of Object.values(fields)) {
      expect(meta.labelKey).toBeTruthy()
      expect(meta.desc).toBeTruthy()
    }
    expect(fields).not.toHaveProperty('name')
    expect(fields).not.toHaveProperty('enabledTools')
    expect(fields).not.toHaveProperty('knowledgeBases')
    expect(api.app.capabilities).toEqual(IOS_HOST_CAPABILITIES)

    expect(mocks.files.has(PROJECTS_FILE)).toBe(false)
    expect(typeof api.project.create).toBe('function')
    expect(typeof api.project.update).toBe('function')
    expect(typeof api.project.delete).toBe('function')
  })

  it('PV-02 create 默认值、落点与 project.changed 回调内新值', async () => {
    writeStateFile(mocks.files, makeState())
    const api = await createApi()
    const events: AppEvent[] = []
    let captured: Promise<{ list: Project[]; byId: Project | null }> | undefined
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      events.push(event)
      captured = (async () => {
        const list = await api.project.list()
        const byId = list[0] ? await api.project.getById(list[0].id) : null
        return { list, byId }
      })()
    })

    const created = await api.project.create({
      path: '/Users/me/My Project',
      systemPrompt: 'hello prompt',
      defaultAgent: 'work'
    })

    expect(created.id).toMatch(/^proj-/)
    expect(created).toMatchObject({
      name: 'My Project',
      path: '/Users/me/My Project',
      systemPrompt: 'hello prompt',
      settings: { defaultAgent: 'work' },
      archivedAt: 0
    })
    expect(created.createdAt).toBe(created.updatedAt)
    expect(created.settings).not.toHaveProperty('enabledTools')
    expect(created.settings).not.toHaveProperty('knowledgeBases')

    expect(readProjectsFile(mocks.files)).toEqual([created])
    expect(readStateFile(mocks.files)).not.toHaveProperty('projects')
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])

    const snapshot = await captured!
    expect(snapshot.list.map((project) => project.id)).toContain(created.id)
    expect(snapshot.byId).toEqual(created)
    await expect(api.project.getById(created.id)).resolves.toEqual(created)
    off()
  })

  it('PV-02b 无 settings 入参时 create 默认 settings 为空对象，name 取路径 basename', async () => {
    const api = await createApi()

    const plain = await api.project.create({ path: '/work/plain' })

    expect(plain).toMatchObject({
      name: 'plain',
      path: '/work/plain',
      systemPrompt: '',
      settings: {},
      archivedAt: 0
    })
    expect(plain.createdAt).toBe(plain.updatedAt)
  })
})

describe('iOS project · 不支持字段显式拒绝', () => {
  it('PV-03 create/update 拒绝全部不支持字段：JSON 不变、零事件、随后合法操作成功', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({
        id: 'p1',
        name: 'P1',
        path: '/work/p1',
        systemPrompt: 'keep',
        settings: { defaultAgent: 'work', enabledTools: ['bash'], knowledgeBases: [] }
      })
    ])
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)

    let index = 0
    for (const testCase of unsupportedProjectParams()) {
      const fileBefore = mocks.files.get(PROJECTS_FILE)
      const projectBefore = await api.project.getById('p1')
      const eventsBefore = events.length

      await expect(
        api.project.create({
          path: `/rejected/${index}`,
          ...testCase.params
        } as never),
        `create ${testCase.label}`
      ).rejects.toThrow(testCase.error)
      await expect(
        api.project.update({
          id: 'p1',
          ...testCase.params
        } as never),
        `update ${testCase.label}`
      ).rejects.toThrow(testCase.error)

      expect(mocks.files.get(PROJECTS_FILE), testCase.label).toBe(fileBefore)
      expect(await api.project.getById('p1'), testCase.label).toEqual(projectBefore)
      expect(events.slice(eventsBefore), testCase.label).toEqual([])

      const created = await api.project.create({
        path: `/ok/${index}`,
        systemPrompt: `ok-${index}`
      })
      expect(created.path, testCase.label).toBe(`/ok/${index}`)
      expect(created.settings).not.toHaveProperty('enabledTools')
      expect(events.slice(eventsBefore), testCase.label).toEqual([{ type: 'project.changed' }])
      index++
    }

    // 公开 create/update 一律拒绝 settings 载荷：零写入、零事件
    let settingsIndex = 0
    for (const testCase of publicSettingsParams()) {
      const fileBefore = mocks.files.get(PROJECTS_FILE)
      const projectBefore = await api.project.getById('p1')
      const eventsBefore = events.length
      await expect(
        api.project.create({
          path: `/settings/${settingsIndex}`,
          ...testCase.params
        } as never),
        `create ${testCase.label}`
      ).rejects.toThrow('Project settings cannot be set directly')
      await expect(
        api.project.update({ id: 'p1', ...testCase.params } as never),
        `update ${testCase.label}`
      ).rejects.toThrow('Project settings cannot be set directly')
      expect(mocks.files.get(PROJECTS_FILE), testCase.label).toBe(fileBefore)
      expect(await api.project.getById('p1'), testCase.label).toEqual(projectBefore)
      expect(events.slice(eventsBefore), testCase.label).toEqual([])
      settingsIndex++
    }
    off()
  })

  it('PV-03b 空数组固定接受为无选择；defaultAgent:work 允许、null 只删该键；非空 enabledTools 拒绝不回写', async () => {
    const api = await createApi()

    const created = await api.project.create({
      path: '/empty',
      knowledgeBases: [],
      enabledTools: []
    })
    expect(created.settings).toEqual({ enabledTools: [], knowledgeBases: [] })

    const withAgent = await api.project.create({ path: '/agent', defaultAgent: 'work' })
    expect(withAgent.settings).toEqual({ defaultAgent: 'work' })

    // 空数组是受支持的“无选择”，允许写回
    await expect(api.project.update({ id: withAgent.id, enabledTools: [] })).resolves.toEqual({
      success: true
    })
    expect((await api.project.getById(withAgent.id))?.settings).toEqual({
      defaultAgent: 'work',
      enabledTools: []
    })

    // 内置工具名与非空扩展同样拒绝
    for (const tools of [['bash'], ['read'], ['mcp:github']]) {
      await expect(api.project.update({ id: withAgent.id, enabledTools: tools })).rejects.toThrow(
        'Project extensions are not supported by the iOS runtime yet'
      )
    }
    expect((await api.project.getById(withAgent.id))?.settings).toEqual({
      defaultAgent: 'work',
      enabledTools: []
    })

    await api.project.update({ id: withAgent.id, defaultAgent: null })
    const afterNull = await api.project.getById(withAgent.id)
    expect(afterNull?.settings).toEqual({ enabledTools: [] })
    expect(afterNull?.settings).not.toHaveProperty('defaultAgent')

    await api.project.update({ id: created.id, enabledTools: [] })
    expect((await api.project.getById(created.id))?.settings).toEqual({
      enabledTools: [],
      knowledgeBases: []
    })
  })
})

describe('iOS project · update 合并、no-op 与归档', () => {
  it('PV-05a update 局部公开字段合并；defaultAgent:null 只删该键；legacy enabledTools 只读保留', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({
        id: 'p1',
        name: 'P1',
        path: '/work/p1',
        systemPrompt: 'old',
        settings: { defaultAgent: 'work', enabledTools: ['bash'], knowledgeBases: ['legacy-kb'] }
      })
    ])
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)

    await expect(api.project.update({ id: 'p1', systemPrompt: 'new prompt' })).resolves.toEqual({
      success: true
    })
    expect(await api.project.getById('p1')).toMatchObject({
      systemPrompt: 'new prompt',
      settings: {
        defaultAgent: 'work',
        enabledTools: ['bash'],
        knowledgeBases: ['legacy-kb']
      }
    })

    await expect(api.project.update({ id: 'p1', knowledgeBases: [] })).resolves.toEqual({
      success: true
    })
    // 公开 settings 载荷不能直接写
    await expect(
      api.project.update({ id: 'p1', settings: { defaultAgent: 'work' } } as never)
    ).rejects.toThrow('Project settings cannot be set directly')

    await expect(api.project.update({ id: 'p1', defaultAgent: null })).resolves.toEqual({
      success: true
    })
    const project = await api.project.getById('p1')
    expect(project?.settings).toEqual({ enabledTools: ['bash'], knowledgeBases: [] })
    expect(project?.settings).not.toHaveProperty('defaultAgent')
    expect(projectEvents(events)).toHaveLength(3)
    off()
  })

  it('PV-05b 全同值 update success true 且零写/零事件/updatedAt 不变；缺失 id success false', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({
        id: 'p1',
        name: 'P1',
        path: '/work/p1',
        systemPrompt: 'keep',
        settings: { knowledgeBases: [] }
      })
    ])
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const before = (await api.project.getById('p1'))!
    mocks.write.mockClear()

    await expect(
      api.project.update({
        id: 'p1',
        name: before.name,
        path: before.path,
        systemPrompt: before.systemPrompt,
        knowledgeBases: []
      })
    ).resolves.toEqual({ success: true })

    expect(mocks.write).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.updatedAt).toBe(before.updatedAt)

    mocks.write.mockClear()
    await expect(api.project.update({ id: 'missing', name: 'X' })).resolves.toEqual({
      success: false
    })
    expect(mocks.write).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(await api.project.list()).toHaveLength(1)
    off()
  })

  it('PV-05c 归档/恢复真实换列表；重复归档 no-op 且 archivedAt/updatedAt/事件不变', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1', archivedAt: 0 })
    ])
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)

    await expect(api.project.update({ id: 'p1', archived: true })).resolves.toEqual({
      success: true
    })
    const archived = (await api.project.getById('p1'))!
    expect(archived.archivedAt).toBeGreaterThan(0)
    expect((await api.project.list()).map((project) => project.id)).not.toContain('p1')
    expect((await api.project.listArchived()).map((project) => project.id)).toContain('p1')
    expect(projectEvents(events)).toHaveLength(1)

    mocks.write.mockClear()
    await expect(api.project.update({ id: 'p1', archived: true })).resolves.toEqual({
      success: true
    })
    expect(mocks.write).not.toHaveBeenCalled()
    expect(projectEvents(events)).toHaveLength(1)
    expect(await api.project.getById('p1')).toMatchObject({
      archivedAt: archived.archivedAt,
      updatedAt: archived.updatedAt
    })

    await expect(api.project.update({ id: 'p1', archived: false })).resolves.toEqual({
      success: true
    })
    expect((await api.project.getById('p1'))?.archivedAt).toBe(0)
    expect((await api.project.list()).map((project) => project.id)).toContain('p1')
    expect((await api.project.listArchived()).map((project) => project.id)).not.toContain('p1')
    expect(projectEvents(events)).toHaveLength(2)

    mocks.write.mockClear()
    await expect(api.project.update({ id: 'p1', archived: false })).resolves.toEqual({
      success: true
    })
    expect(mocks.write).not.toHaveBeenCalled()
    expect(projectEvents(events)).toHaveLength(2)
    off()
  })
})

describe('iOS project · 状态文件隔离', () => {
  it('PV-06 ios-state.projects 冲突完全忽略：不迁移/不覆盖/不写回，persist 后无 projects 键', async () => {
    const legacy = makeProject({
      id: 'legacy-project',
      name: 'Legacy',
      path: '/legacy/path',
      systemPrompt: 'legacy prompt'
    })
    const existingJson = makeProject({
      id: 'json-project',
      name: 'Json',
      path: '/json/path',
      updatedAt: 2000
    })
    writeProjectsFile(mocks.files, [existingJson])
    writeStateFile(
      mocks.files,
      makeState({
        projects: [legacy],
        sessions: [makeSession('existing-session')],
        customField: { keep: true }
      })
    )
    const stateBefore = mocks.files.get(STATE_FILE)

    const api = await createApi()
    expect((await api.project.list()).map((project) => project.id)).toEqual(['json-project'])
    expect((await api.project.listArchived()).map((project) => project.id)).not.toContain(
      'legacy-project'
    )
    const stateAfterProviderCleanup = mocks.files.get(STATE_FILE)!
    const parsedBefore = JSON.parse(stateBefore!) as Record<string, unknown>
    delete parsedBefore.providers
    delete parsedBefore.models
    delete parsedBefore.oauthRecords
    expect(JSON.parse(stateAfterProviderCleanup)).toEqual(parsedBefore)
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['json-project'])

    const created = await api.project.create({ path: '/created' })
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual([
      created.id,
      'json-project'
    ])
    expect(readProjectsFile(mocks.files).some((project) => project.id === 'legacy-project')).toBe(
      false
    )
    expect(mocks.files.get(STATE_FILE)).toBe(stateAfterProviderCleanup)

    await api.session.create({ title: 'trigger persist' })
    await api.session.markUnread('existing-session')
    const persisted = readStateFile(mocks.files)
    expect(persisted).not.toHaveProperty('projects')
    expect(readSessionsFile(mocks.files).map((session) => session.id)).toEqual(
      expect.arrayContaining(['existing-session'])
    )
    expect(
      readSessionsFile(mocks.files).some((session) => session.title === 'trigger persist')
    ).toBe(true)
    expect(JSON.stringify(persisted)).not.toContain('legacy-project')
    expect(JSON.stringify(persisted)).not.toContain('legacy/path')
    expect(mocks.files.get(STATE_FILE)).not.toBe(stateBefore)
  })
})

describe('iOS project · 写未提交与并发', () => {
  it('PV-07 写未提交时快照/磁盘/事件旧且 promise 未结算；释放后 1 次事件且回调内读到新值', async () => {
    const seed = makeProject({ id: 'p1', name: 'Old', path: '/work/p1', updatedAt: 1000 })
    writeProjectsFile(mocks.files, [seed])
    const api = await createApi()
    const events: AppEvent[] = []
    const snapshots: Array<Promise<{ byId: Project | null; list: Project[] }>> = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      events.push(event)
      snapshots.push(captureProjectSnapshot(api, 'p1'))
    })
    const seedRaw = mocks.files.get(PROJECTS_FILE)
    const writeStarted = deferred<void>()
    const releaseWrite = deferred<void>()
    let blocked = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && blocked) {
        blocked = false
        writeStarted.resolve()
        await releaseWrite.promise
      }
      mocks.files.set(path, text)
    })

    const pending = api.project.update({ id: 'p1', name: 'New' })
    await writeStarted.promise

    expect(await isSettled(pending)).toBe(false)
    expect((await api.project.getById('p1'))?.name).toBe('Old')
    expect((await api.project.list()).map((project) => project.name)).toEqual(['Old'])
    expect(mocks.files.get(PROJECTS_FILE)).toBe(seedRaw)
    expect(events).toEqual([])

    releaseWrite.resolve()
    await expect(pending).resolves.toEqual({ success: true })

    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.getById('p1'))?.name).toBe('New')
    expect(readProjectsFile(mocks.files)[0]?.name).toBe('New')
    const snapshot = await snapshots[0]!
    expect(snapshot.byId?.name).toBe('New')
    expect(snapshot.list.map((project) => project.name)).toEqual(['New'])
    off()
  })

  it('PV-08 并发两次 update 不覆盖不丢键并按序发事件；并发 create 保留两条', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({
        id: 'p1',
        path: '/work/p1',
        systemPrompt: 'old prompt',
        settings: { defaultAgent: 'work', knowledgeBases: [] }
      })
    ])
    const api = await createApi()
    mocks.write.mockClear()
    const events: AppEvent[] = []
    const snapshots: Array<Promise<{ byId: Project | null; list: Project[] }>> = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      events.push(event)
      snapshots.push(captureProjectSnapshot(api, 'p1'))
    })
    const writeStarted = deferred<void>()
    const releaseWrite = deferred<void>()
    let firstProjectWrite = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && firstProjectWrite) {
        firstProjectWrite = false
        writeStarted.resolve()
        await releaseWrite.promise
      }
      mocks.files.set(path, text)
    })

    const first = api.project.update({ id: 'p1', systemPrompt: 'prompt v2' })
    await writeStarted.promise
    const second = api.project.update({ id: 'p1', defaultAgent: null })

    expect(await isSettled(second)).toBe(false)
    expect(await isSettled(first)).toBe(false)
    expect(mocks.write).toHaveBeenCalledTimes(1)

    releaseWrite.resolve()
    await expect(first).resolves.toEqual({ success: true })
    await expect(second).resolves.toEqual({ success: true })

    expect((await api.project.getById('p1'))?.settings).toEqual({
      knowledgeBases: []
    })
    expect((await api.project.getById('p1'))?.systemPrompt).toBe('prompt v2')
    expect(projectEvents(events)).toHaveLength(2)
    const [firstSnapshot, secondSnapshot] = await Promise.all(snapshots)
    expect(firstSnapshot?.byId?.systemPrompt).toBe('prompt v2')
    expect(firstSnapshot?.byId?.settings.defaultAgent).toBe('work')
    expect(secondSnapshot?.byId?.systemPrompt).toBe('prompt v2')
    expect(secondSnapshot?.byId?.settings).not.toHaveProperty('defaultAgent')

    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    const createStarted = deferred<void>()
    const releaseCreate = deferred<void>()
    let firstCreateWrite = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && firstCreateWrite) {
        firstCreateWrite = false
        createStarted.resolve()
        await releaseCreate.promise
      }
      mocks.files.set(path, text)
    })
    const createOne = api.project.create({ path: '/one' })
    await createStarted.promise
    const createTwo = api.project.create({ path: '/two' })
    expect(await isSettled(createTwo)).toBe(false)

    releaseCreate.resolve()
    const [one, two] = await Promise.all([createOne, createTwo])
    expect(new Set([one.id, two.id]).size).toBe(2)
    expect(
      (await api.project.list())
        .map((project) => project.path)
        .filter((path) => path === '/one' || path === '/two')
        .sort()
    ).toEqual(['/one', '/two'])
    expect(readProjectsFile(mocks.files).filter((project) => project.path === '/one')).toHaveLength(
      1
    )
    expect(readProjectsFile(mocks.files).filter((project) => project.path === '/two')).toHaveLength(
      1
    )
    off()
  })
})

describe('iOS project · 删除生命周期', () => {
  function seedDeleteFixture(): void {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', {
            projectId: 'p1',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('child', {
            projectId: 'p1',
            parentId: 'root',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('grandchild', {
            projectId: 'p1',
            parentId: 'child',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('bot', {
            settings: {
              bot: 'helper',
              workProject: 'p1',
              workingDirectory: '/work/p1'
            }
          }),
          makeSession('bot-child', {
            parentId: 'bot',
            settings: {
              bot: 'helper',
              workProject: 'p1',
              workingDirectory: '/work/p1'
            }
          }),
          makeSession('other-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          })
        ],
        unreadSessionIds: ['root', 'child', 'bot', 'other-member'],
        aclEntries: [
          makeAclEntry('root', 1),
          makeAclEntry('child', 2),
          makeAclEntry('bot', 3),
          makeAclEntry('other-member', 4)
        ]
      })
    )
    for (const id of ['root', 'child', 'grandchild', 'bot', 'bot-child', 'other-member']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
  }

  it('PV-09 删除级联子会话后序清理，保留 workProject bot 与其他项目', async () => {
    seedDeleteFixture()
    const api = await createApi()
    const events: AppEvent[] = []
    const snapshots: Array<Promise<{ byId: Project | null; list: Project[] }>> = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      events.push(event)
      snapshots.push(captureProjectSnapshot(api, 'p1'))
    })

    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })

    expect(mocks.sessionDeletes).toEqual(['grandchild', 'child', 'root'])
    expect(mocks.storageDeletes).toEqual([
      'shuvix-ios-session-grandchild',
      'shuvix-ios-session-child',
      'shuvix-ios-session-root'
    ])
    for (const kept of ['bot', 'bot-child', 'other-member']) {
      expect(mocks.storageNames.has(`shuvix-ios-session-${kept}`)).toBe(true)
    }
    expect(mocks.storageNames.has('shuvix-ios-session-root')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-child')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-grandchild')).toBe(false)

    const state = readStateFile(mocks.files)
    const stateSessions = state.sessions as Array<{ id: string }>
    expect(stateSessions.map((session) => session.id)).toEqual(['bot', 'bot-child', 'other-member'])
    expect(state.unreadSessionIds).toEqual(['bot', 'other-member'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['bot', 'other-member'])

    expect((await api.project.list()).map((project) => project.id)).toEqual(['p2'])
    expect(await api.project.getById('p1')).toBeNull()
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    const snapshot = await snapshots[0]!
    expect(snapshot.byId).toBeNull()
    expect(snapshot.list.map((project) => project.id)).not.toContain('p1')
    off()
  })

  it('PV-10a sessionHost.delete 中途失败：reject、项目保留、零事件；重试成功仅一次事件', async () => {
    seedDeleteFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('session runtime busy')
    mocks.setDeleteFailure('child', failure)

    await expect(api.project.delete({ id: 'p1' })).rejects.toBe(failure)

    expect(mocks.sessionDeletes).toEqual(['grandchild', 'child'])
    expect(events).toEqual([])
    expect((await api.project.list()).map((project) => project.id).sort()).toEqual(['p1', 'p2'])
    expect(
      readProjectsFile(mocks.files)
        .map((project) => project.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    const stateAfterFailure = readStateFile(mocks.files)
    expect((stateAfterFailure.sessions as Array<{ id: string }>).map((s) => s.id)).toContain('root')
    expect(stateAfterFailure.unreadSessionIds).toContain('root')

    mocks.sessionDeletes.length = 0
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['grandchild', 'child', 'root'])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.list()).map((project) => project.id)).toEqual(['p2'])
    const stateAfterRetry = readStateFile(mocks.files)
    expect((stateAfterRetry.sessions as Array<{ id: string }>).map((s) => s.id)).toEqual([
      'bot',
      'bot-child',
      'other-member'
    ])
    off()
  })

  it('PV-10b 项目写失败：reject、项目保留、零事件；重试成功仅一次事件', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [makeSession('root', { projectId: 'p1' })]
      })
    )
    mocks.storageNames.add('shuvix-ios-session-root')
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('preview project storage write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.delete({ id: 'p1' })).rejects.toBe(failure)

    expect(events).toEqual([])
    expect((await api.project.list()).map((project) => project.id).sort()).toEqual(['p1', 'p2'])
    expect(
      readProjectsFile(mocks.files)
        .map((project) => project.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    expect(mocks.sessionDeletes).toEqual(['root'])
    expect(mocks.storageNames.has('shuvix-ios-session-root')).toBe(false)
    expect((await api.project.list()).some((project) => project.id === 'p1')).toBe(true)
    expect(
      (readStateFile(mocks.files).sessions as Array<{ id: string }>).map((session) => session.id)
    ).not.toContain('root')

    // 重试时成员元数据/转写已清：只删项目，不再调用成员删除
    mocks.sessionDeletes.length = 0
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual([])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.list()).map((project) => project.id)).toEqual(['p2'])
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    off()
  })

  it('DEL-03b 跨项目父子/非成员保护：p1 根的 p2 child 不被级联，p2 成员、ACL 与存储完全保留', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('R1', { projectId: 'p1' }),
          makeSession('C1', { projectId: 'p1', parentId: 'R1' }),
          makeSession('X2', { projectId: 'p2', parentId: 'R1' }),
          makeSession('M2', { projectId: 'p2' })
        ],
        unreadSessionIds: ['R1', 'C1', 'X2', 'M2'],
        aclEntries: [
          makeAclEntry('R1', 1),
          makeAclEntry('C1', 2),
          makeAclEntry('X2', 3),
          makeAclEntry('M2', 4)
        ]
      })
    )
    for (const id of ['R1', 'C1', 'X2', 'M2']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['C1', 'R1'])
    expect(mocks.storageNames.has('shuvix-ios-session-R1')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-C1')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-X2')).toBe(true)
    expect(mocks.storageNames.has('shuvix-ios-session-M2')).toBe(true)
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'X2',
      'M2'
    ])
    expect(state.unreadSessionIds).toEqual(['X2', 'M2'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['X2', 'M2'])
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    off()
  })
})

describe('iOS project · 路径更新与 bot 快照', () => {
  it('PV-11 路径变化更新 workProject bot 及子会话快照，成员实时解析，其他会话不动；回调内 state 已新', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/old/root' }),
      makeProject({ id: 'p2', name: 'P2', path: '/other' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('member', {
            projectId: 'p1',
            settings: { workingDirectory: '/old/root' }
          }),
          makeSession('bot', {
            settings: {
              bot: 'helper',
              workProject: 'p1',
              workingDirectory: '/old/root'
            }
          }),
          makeSession('bot-child', {
            parentId: 'bot',
            settings: {
              bot: 'helper',
              workProject: 'p1',
              workingDirectory: '/old/root'
            }
          }),
          makeSession('other-bot', {
            settings: {
              bot: 'other',
              workProject: 'p2',
              workingDirectory: '/other'
            }
          }),
          makeSession('temp', {
            settings: { workingDirectory: '/tmp/own' }
          })
        ]
      })
    )
    const api = await createApi()
    const events: AppEvent[] = []
    const callbackStates: string[] = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      events.push(event)
      callbackStates.push(mocks.files.get(SESSIONS_FILE) ?? '')
    })
    mocks.write.mockClear()

    await expect(api.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })

    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(callbackStates).toHaveLength(1)
    const stateDuringEvent = parsedSessionsText(callbackStates[0]!)
    const duringById = new Map(stateDuringEvent.map((session) => [session.id, session]))
    expect(
      (duringById.get('bot')?.settings as { workingDirectory?: string }).workingDirectory
    ).toBe('/new/root')
    expect(
      (duringById.get('bot-child')?.settings as { workingDirectory?: string }).workingDirectory
    ).toBe('/new/root')

    const stateWrites = mocks.write.mock.calls.filter(([path]) => path === STATE_FILE)
    expect(stateWrites).toHaveLength(0)
    const sessionWrites = mocks.write.mock.calls.filter(([path]) => path === SESSIONS_FILE)
    expect(sessionWrites).toHaveLength(1)
    const state = readStateFile(mocks.files)
    const byId = new Map(
      (state.sessions as Array<{ id: string; settings: { workingDirectory?: string } }>).map(
        (session) => [session.id, session]
      )
    )
    expect(byId.get('bot')?.settings.workingDirectory).toBe('/new/root')
    expect(byId.get('bot-child')?.settings.workingDirectory).toBe('/new/root')
    expect(byId.get('member')?.settings.workingDirectory).toBe('/old/root')
    expect(byId.get('other-bot')?.settings.workingDirectory).toBe('/other')
    expect(byId.get('temp')?.settings.workingDirectory).toBe('/tmp/own')

    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/new/root')
      expect(info?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('other-bot'))?.workingDirectory).toBe('/other')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    off()
  })

  it('PV-11b 仅改名不写 state；无漂移同 path 同步是 no-op（不产生 changed 且零写）', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'p1', name: 'P1', path: '/old/root' })])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/root' }
          })
        ]
      })
    )
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    mocks.write.mockClear()

    await expect(api.project.update({ id: 'p1', name: 'Renamed' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(1)
    expect(mocks.write.mock.calls.filter(([path]) => path === STATE_FILE)).toHaveLength(0)
    expect(
      (
        readStateFile(mocks.files).sessions as Array<{
          id: string
          settings: { workingDirectory?: string }
        }>
      ).find((session) => session.id === 'bot')?.settings.workingDirectory
    ).toBe('/old/root')

    const beforeSamePath = (await api.project.getById('p1'))!
    mocks.write.mockClear()
    await expect(api.project.update({ id: 'p1', path: '/old/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(1)
    expect(mocks.write).not.toHaveBeenCalled()
    expect((await api.project.getById('p1'))?.updatedAt).toBe(beforeSamePath.updatedAt)
    off()
  })

  it('PV-11c 快照落盘失败：项目路径与 bot 快照都回滚旧值、0 事件、重载一致；重试与之后删除回退对齐已提交路径', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/old/root' }),
      makeProject({ id: 'p2', name: 'P2', path: '/other' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/root' }
          }),
          makeSession('bot-child', {
            parentId: 'bot',
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/root' }
          }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })
        ]
      })
    )
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const stateBefore = mocks.files.get(SESSIONS_FILE)
    const failure = new Error('preview session write failed')
    let failStateOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failStateOnce) {
        failStateOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.update({ id: 'p1', path: '/new/root' })).rejects.toBe(failure)

    expect(events).toEqual([])
    // 项目自身存储/快照也回到旧值（不只回滚 bot 快照）
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect(readProjectsFile(mocks.files).find((project) => project.id === 'p1')?.path).toBe(
      '/old/root'
    )
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
    }
    expect(mocks.files.get(SESSIONS_FILE)).toBe(stateBefore)
    const state = readStateFile(mocks.files)
    const byId = new Map(
      (state.sessions as Array<{ id: string; settings: { workingDirectory?: string } }>).map(
        (session) => [session.id, session]
      )
    )
    expect(byId.get('bot')?.settings.workingDirectory).toBe('/old/root')
    expect(byId.get('bot-child')?.settings.workingDirectory).toBe('/old/root')
    off()

    // 重载同一持久化后端：仍旧是旧路径
    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.project.getById('p1')).toMatchObject({ path: '/old/root' })
    expect((await reloaded.session.getById('bot'))?.workingDirectory).toBe('/old/root')
    expect((await reloaded.session.getById('bot'))?.settings.workingDirectory).toBe('/old/root')

    // 重试同参成功：项目与快照都到新路径，恰 1 次事件
    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    const retry = subscribeProjectChanges(reloaded)
    await expect(reloaded.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(retry.events).toEqual([{ type: 'project.changed' }])
    expect((await reloaded.project.getById('p1'))?.path).toBe('/new/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await reloaded.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/new/root')
      expect(info?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect((await reloaded.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')

    // 删除项目后 bot 回退到已提交的新路径
    retry.events.length = 0
    await reloaded.project.delete({ id: 'p1' })
    expect(await reloaded.project.getById('p1')).toBeNull()
    expect((await reloaded.session.getById('bot'))?.workingDirectory).toBe('/new/root')
    expect(retry.events).toEqual([{ type: 'project.changed' }])
    retry.off()
  })

  it('PV-11d 项目存储本身写失败：项目与 bot 均保持旧路径、0 事件；重试收敛后删除回退新路径', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'p1', name: 'P1', path: '/old/root' })])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/root' }
          })
        ]
      })
    )
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('project write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.update({ id: 'p1', path: '/new/root' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/old/root')
    expect((await api.session.getById('bot'))?.settings.workingDirectory).toBe('/old/root')
    expect(readStateFile(mocks.files).sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'bot',
          settings: expect.objectContaining({ workingDirectory: '/old/root' })
        })
      ])
    )

    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    await expect(api.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('bot'))?.settings.workingDirectory).toBe('/new/root')
    await api.project.delete({ id: 'p1' })
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('bot'))?.settings.workingDirectory).toBe('/new/root')
    off()
  })
})

describe('iOS project · 写失败与预览存储损坏', () => {
  it('PV-13a create 写失败 reject、数据不变、零事件；随后成功写一次事件', async () => {
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('create project write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.create({ path: '/failed' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect(mocks.files.has(PROJECTS_FILE)).toBe(false)
    expect(await api.project.list()).toEqual([])

    const created = await api.project.create({ path: '/ok' })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual([created.id])
    off()
  })

  it('PV-13b update 写失败 reject、数据不变、零事件；随后成功写一次事件', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'p1', name: 'Old', path: '/work/p1' })])
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const beforeRaw = mocks.files.get(PROJECTS_FILE)
    const failure = new Error('update project write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.update({ id: 'p1', name: 'New' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.name).toBe('Old')
    expect(mocks.files.get(PROJECTS_FILE)).toBe(beforeRaw)

    await expect(api.project.update({ id: 'p1', name: 'New' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.getById('p1'))?.name).toBe('New')
    off()
  })

  it('PV-13c delete 写失败 reject、项目保留、零事件；随后成功写一次事件', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'p1', name: 'P1', path: '/work/p1' })])
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const beforeRaw = mocks.files.get(PROJECTS_FILE)
    const failure = new Error('delete project write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.delete({ id: 'p1' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.id).toBe('p1')
    expect(mocks.files.get(PROJECTS_FILE)).toBe(beforeRaw)

    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(await api.project.getById('p1')).toBeNull()
    expect(readProjectsFile(mocks.files)).toEqual([])
    off()
  })

  it('PV-13d ios-projects.json 非法 JSON 初始化 fail-closed，不覆盖也不假装空库', async () => {
    const broken = '{not valid json'
    mocks.files.set(PROJECTS_FILE, broken)

    await expect(createApi()).rejects.toThrow('Invalid preview project storage')

    expect(mocks.files.get(PROJECTS_FILE)).toBe(broken)
    expect(mocks.write.mock.calls.filter(([path]) => path === PROJECTS_FILE)).toEqual([])
  })

  it('PV-13e 非数组 JSON 当前行为按空库处理，后续写入覆盖为数组', async () => {
    const nonArray = JSON.stringify({ projects: [{ id: 'ignored' }] })
    mocks.files.set(PROJECTS_FILE, nonArray)
    const api = await createApi()

    expect(await api.project.list()).toEqual([])
    expect(await api.project.getById('ignored')).toBeNull()

    const created = await api.project.create({ path: '/created' })
    expect(readProjectsFile(mocks.files)).toEqual([created])
  })
})

describe('iOS project · 重建恢复（preview）', () => {
  it('RLD-01 resetModules 后恢复活动/归档/settings/bot 快照，已删不复活，旧 projects 不回流，新订阅收到事件', async () => {
    const legacy = makeProject({ id: 'legacy', name: 'Legacy', path: '/legacy' })
    writeProjectsFile(mocks.files, [
      makeProject({
        id: 'p-a',
        name: 'Alpha',
        path: '/work/alpha',
        systemPrompt: 'alpha prompt',
        settings: { enabledTools: ['bash'], knowledgeBases: [] },
        createdAt: 100,
        updatedAt: 100
      }),
      makeProject({
        id: 'p-arch',
        name: 'Archived',
        path: '/work/arch',
        settings: {},
        archivedAt: 500,
        createdAt: 90,
        updatedAt: 90
      }),
      makeProject({
        id: 'p-del',
        name: 'Delete',
        path: '/work/del',
        settings: {},
        createdAt: 80,
        updatedAt: 80
      })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        projects: [legacy],
        sessions: [
          makeSession('bot-1', {
            settings: {
              bot: 'helper',
              workProject: 'p-a',
              workingDirectory: '/work/alpha'
            }
          }),
          makeSession('bot-child', {
            parentId: 'bot-1',
            settings: {
              bot: 'helper',
              workProject: 'p-a',
              workingDirectory: '/work/alpha'
            }
          }),
          makeSession('member-1', {
            projectId: 'p-a',
            settings: { workingDirectory: '/work/alpha' }
          })
        ]
      })
    )

    const firstApi = await createApi()
    await firstApi.project.delete({ id: 'p-del' })
    await firstApi.project.update({ id: 'p-a', path: '/work/alpha2' })
    await firstApi.project.update({ id: 'p-a', systemPrompt: 'alpha prompt v2' })
    const created = await firstApi.project.create({ path: '/work/new', name: 'New' })
    await firstApi.project.update({ id: created.id, archived: true })
    await firstApi.session.markUnread('member-1')
    expect(readStateFile(mocks.files)).not.toHaveProperty('projects')

    vi.resetModules()
    const secondApi = await createApi()

    const active = await secondApi.project.list()
    expect(active.map((project) => project.id)).toEqual(['p-a'])
    expect(active[0]).toMatchObject({
      id: 'p-a',
      name: 'Alpha',
      path: '/work/alpha2',
      systemPrompt: 'alpha prompt v2',
      settings: { enabledTools: ['bash'], knowledgeBases: [] },
      createdAt: 100,
      archivedAt: 0
    })

    const archived = await secondApi.project.listArchived()
    expect(archived.map((project) => project.id).sort()).toEqual(['p-arch', created.id].sort())
    expect(await secondApi.project.getById('p-del')).toBeNull()
    expect(await secondApi.project.getById('p-arch')).toMatchObject({ archivedAt: 500 })
    expect(await secondApi.project.getById('legacy')).toBeNull()

    const persistedState = readStateFile(mocks.files)
    expect(persistedState).not.toHaveProperty('projects')
    const botRows = persistedState.sessions as Array<{
      id: string
      settings: { workingDirectory?: string }
    }>
    expect(botRows.find((session) => session.id === 'bot-1')?.settings.workingDirectory).toBe(
      '/work/alpha2'
    )
    expect(botRows.find((session) => session.id === 'bot-child')?.settings.workingDirectory).toBe(
      '/work/alpha2'
    )
    expect(botRows.find((session) => session.id === 'member-1')?.settings.workingDirectory).toBe(
      '/work/alpha'
    )
    expect((await secondApi.session.getById('bot-1'))?.workingDirectory).toBe('/work/alpha2')
    expect((await secondApi.session.getById('member-1'))?.workingDirectory).toBe('/work/alpha2')

    const snapshots: Array<Promise<{ byId: Project | null; list: Project[] }>> = []
    const { events, off } = subscribeProjectChanges(secondApi, () => {
      snapshots.push(captureProjectSnapshot(secondApi, 'p-a'))
    })
    await secondApi.project.update({ id: 'p-a', name: 'Alpha v2' })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    const snapshot = await snapshots[0]!
    expect(snapshot.byId?.name).toBe('Alpha v2')
    expect(snapshot.list.find((project) => project.id === 'p-a')?.name).toBe('Alpha v2')
    off()
  })
})

describe('iOS project · 删除元数据落盘失败（IDEL，真实文件桥）', () => {
  function seedIdelFixture(): void {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', {
            projectId: 'p1',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('child', {
            projectId: 'p1',
            parentId: 'root',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          }),
          makeSession('bot', {
            settings: {
              bot: 'helper',
              workProject: 'p1',
              workingDirectory: '/work/p1'
            }
          })
        ],
        unreadSessionIds: ['root', 'child', 'p2-member', 'bot'],
        aclEntries: [
          makeAclEntry('root', 1),
          makeAclEntry('child', 2),
          makeAclEntry('p2-member', 3),
          makeAclEntry('bot', 4)
        ]
      })
    )
    for (const id of ['root', 'child', 'p2-member', 'bot']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
  }

  it('IDEL-01 ios-state.json 写失败：拒绝删除并恢复内存、0 事件、磁盘不变；重载一致；重试再次经生命周期清理并恰 1 次事件', async () => {
    seedIdelFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const stateBefore = mocks.files.get(STATE_FILE)
    const projectsBefore = mocks.files.get(PROJECTS_FILE)
    const failure = new Error('ios-state write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.delete({ id: 'p1' })).rejects.toBe(failure)

    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.id).toBe('p1')
    expect((await api.project.list()).map((project) => project.id)).toContain('p1')
    expect((await api.session.getById('root'))?.id).toBe('root')
    expect((await api.session.getById('child'))?.id).toBe('child')
    expect((await api.session.getById('bot'))?.id).toBe('bot')
    expect(Object.keys(await api.session.unread())).toEqual(
      expect.arrayContaining(['root', 'child', 'bot', 'p2-member'])
    )
    expect((await api.session.listAcl('root')).some((entry) => entry.sessionId === 'root')).toBe(
      true
    )
    expect((await api.session.listAcl('child')).some((entry) => entry.sessionId === 'child')).toBe(
      true
    )
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(mocks.files.get(PROJECTS_FILE)).toBe(projectsBefore)
    off()

    // 重载同一持久化后端：p1 与成员都在，无 tombstone/半删
    vi.resetModules()
    const reloaded = await createApi()
    expect((await reloaded.project.getById('p1'))?.id).toBe('p1')
    expect((await reloaded.project.list()).map((project) => project.id).sort()).toEqual([
      'p1',
      'p2'
    ])
    expect((await reloaded.session.getById('root'))?.id).toBe('root')
    expect((await reloaded.session.getById('child'))?.id).toBe('child')
    expect(Object.keys(await reloaded.session.unread())).toEqual(
      expect.arrayContaining(['root', 'child', 'bot', 'p2-member'])
    )
    expect((await reloaded.session.listAcl('root')).some((entry) => entry.source === 'user')).toBe(
      true
    )

    // 重试：清除故障后成功；生命周期再次收到成员删除（未因先删内存行而误判为空）
    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    mocks.sessionDeletes.length = 0
    const snapshots: Array<Promise<Project | null>> = []
    const retry = subscribeProjectChanges(reloaded, () => {
      snapshots.push(reloaded.project.getById('p1'))
    })
    await expect(reloaded.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })

    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    expect(mocks.storageNames.has('shuvix-ios-session-root')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-child')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-p2-member')).toBe(true)
    expect(mocks.storageNames.has('shuvix-ios-session-bot')).toBe(true)
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member',
      'bot'
    ])
    expect(state.unreadSessionIds).toEqual(['p2-member', 'bot'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['p2-member', 'bot'])
    expect(await reloaded.project.getById('p1')).toBeNull()
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    expect(retry.events).toEqual([{ type: 'project.changed' }])
    expect(await snapshots[0]).toBeNull()
    retry.off()
  })

  it('IDEL-02 多根：第 2 根元数据落盘失败时第 1 根已消失、第 2 根与项目保留；重载一致；重试清第 2 根并删项目', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root1', { projectId: 'p1' }),
          makeSession('root2', { projectId: 'p1' }),
          makeSession('p2-member', { projectId: 'p2' })
        ],
        unreadSessionIds: ['root1', 'root2', 'p2-member'],
        aclEntries: [
          makeAclEntry('root1', 1),
          makeAclEntry('root2', 2),
          makeAclEntry('p2-member', 3)
        ]
      })
    )
    for (const id of ['root1', 'root2', 'p2-member']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('ios-state second write failed')
    let stateWrites = 0
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE) {
        stateWrites++
        if (stateWrites === 2) throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.delete({ id: 'p1' })).rejects.toBe(failure)
    expect(events).toEqual([])
    // 第 1 根的 SQL 行已删但最终 JSON 清理失败：pending 记录与未读保留待恢复，第 2 根仍在
    const disk = readStateFile(mocks.files)
    expect((disk.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'root2',
      'p2-member'
    ])
    expect(disk.unreadSessionIds).toEqual(['root1', 'root2', 'p2-member'])
    expect(readStateFile(mocks.files).pendingSessionDeletions).toEqual([
      expect.objectContaining({ sessionIds: ['root1'], scopeProjectId: 'p1' })
    ])
    expect(await api.session.getById('root1')).toBeNull()
    expect((await api.session.getById('root2'))?.id).toBe('root2')
    expect((await api.project.getById('p1'))?.id).toBe('p1')
    off()

    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.session.getById('root1')).toBeNull()
    expect((await reloaded.session.getById('root2'))?.id).toBe('root2')
    expect((await reloaded.project.getById('p1'))?.id).toBe('p1')

    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    mocks.sessionDeletes.length = 0
    const retry = subscribeProjectChanges(reloaded)
    await expect(reloaded.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['root2'])
    expect(retry.events).toEqual([{ type: 'project.changed' }])
    const after = readStateFile(mocks.files)
    expect((after.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member'
    ])
    expect((after.unreadSessionIds as string[]).includes('root2')).toBe(false)
    expect((after.unreadSessionIds as string[]).includes('root1')).toBe(false)
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(await reloaded.project.getById('p1')).toBeNull()
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    retry.off()
  })
})

describe('iOS project · 成员准入与删除全窗口（preview）', () => {
  function seedAdmissionFixture(): void {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', {
            projectId: 'p1',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('child', {
            projectId: 'p1',
            parentId: 'root',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/work/p1' }
          })
        ],
        unreadSessionIds: ['root', 'child', 'p2-member', 'bot'],
        aclEntries: [
          makeAclEntry('root', 1),
          makeAclEntry('child', 2),
          makeAclEntry('p2-member', 3),
          makeAclEntry('bot', 4)
        ]
      })
    )
    for (const id of ['root', 'child', 'p2-member', 'bot']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
  }

  it('ADM-IOS-PV-01 真实转写删除挂起在 root 时移出/移入均失败、成员仍在 p1、0 事件；释放后清理完成恰 1 次事件', async () => {
    seedAdmissionFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const started = deferred<void>()
    const gate = deferred<void>()
    const attempted: string[] = []
    let gated = false
    mocks.idebDelete.mockImplementation(async (name: string) => {
      attempted.push(name)
      if (name === 'shuvix-ios-session-root' && !gated) {
        gated = true
        started.resolve()
        await gate.promise
      }
      mocks.storageDeletes.push(name)
      mocks.storageNames.delete(name)
    })

    const deleting = api.project.delete({ id: 'p1' })
    await started.promise
    expect(await isSettled(deleting)).toBe(false)
    expect(attempted).toEqual(['shuvix-ios-session-child', 'shuvix-ios-session-root'])
    expect(events).toEqual([])

    // 挂起在 root 转写删除：移出与移入都被准入拒绝
    await expect(api.session.updateProject({ id: 'root', projectId: null })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateProject({ id: 'root', projectId: 'p2' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateProject({ id: 'p2-member', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    expect((await api.session.getById('root'))?.projectId).toBe('p1')
    expect((await api.session.getById('p2-member'))?.projectId).toBe('p2')
    const stateDuring = readStateFile(mocks.files)
    expect((stateDuring.sessions as Array<{ id: string }>).map((session) => session.id)).toContain(
      'root'
    )
    expect(events).toEqual([])

    gate.resolve(undefined)
    await expect(deleting).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member',
      'bot'
    ])
    expect(state.unreadSessionIds).toEqual(['p2-member', 'bot'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['p2-member', 'bot'])
    expect(mocks.storageNames.has('shuvix-ios-session-root')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-child')).toBe(false)
    expect(mocks.storageNames.has('shuvix-ios-session-p2-member')).toBe(true)
    expect(mocks.storageNames.has('shuvix-ios-session-bot')).toBe(true)
    expect((await api.project.list()).map((project) => project.id)).toEqual(['p2'])
    expect(await api.project.getById('p1')).toBeNull()
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    off()
  })

  it('ADM-IOS-PV-02 项目存储删除写入前迟到成员：新建/移入被拒且不落新 p1 成员；释放后删除成功，重载无残留', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          })
        ]
      })
    )
    for (const id of ['root', 'p2-member']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === PROJECTS_FILE && !gated) {
        gated = true
        started.resolve()
        await gate.promise
      }
      mocks.files.set(path, text)
    })
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')

    const deleting = api.project.delete({ id: 'p1' })
    await started.promise
    // 成员已清理并落盘，停在项目文件删除写入之前
    expect(mocks.sessionDeletes).toEqual(['root'])
    const stateDuring = readStateFile(mocks.files)
    expect((stateDuring.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member'
    ])
    expect(events).toEqual([])
    expect(await isSettled(deleting)).toBe(false)

    await expect(api.session.create({ projectId: 'p1' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    await expect(api.session.updateProject({ id: 'p2-member', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    expect((await api.session.getById('p2-member'))?.projectId).toBe('p2')
    const sessionsDuring = await api.session.list()
    expect(
      sessionsDuring.filter(
        (session) => (session as { projectId?: string | null }).projectId === 'p1'
      )
    ).toEqual([])
    expect(events).toEqual([])

    gate.resolve(undefined)
    await expect(deleting).resolves.toEqual({ success: true })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    off()

    vi.resetModules()
    const reloaded = await createApi()
    const reloadedSessions = await reloaded.session.list()
    expect(
      reloadedSessions.filter(
        (session) => (session as { projectId?: string | null }).projectId === 'p1'
      )
    ).toEqual([])
    expect((await reloaded.project.list()).map((project) => project.id)).toEqual(['p2'])
  })

  it('ADM-IOS-03 删除后陈旧 id：新建/移入失败；无项目与新项目写成功；无任何 session 指向 p1', async () => {
    seedAdmissionFixture()
    const api = await createApi()
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')

    await expect(api.session.create({ projectId: 'p1' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    await expect(api.session.updateProject({ id: 'p2-member', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.create({ title: 'no-project' })).resolves.toMatchObject({
      title: 'no-project',
      projectId: null
    })
    await expect(api.session.create({ title: 'in-p2', projectId: 'p2' })).resolves.toMatchObject({
      title: 'in-p2',
      projectId: 'p2'
    })
    await expect(
      api.session.updateTitle({ id: 'p2-member', title: 'P2 renamed' })
    ).resolves.toEqual({ success: true })
    await expect(api.session.markUnread('p2-member')).resolves.toEqual({ success: true })
    await expect(api.session.markRead('p2-member')).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({ id: 'p2-member', target: '/granted/after', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      api.session.updateEnabledTools({ id: 'p2-member', enabledTools: [] })
    ).resolves.toEqual({ success: true })
    expect((await api.session.getById('p2-member'))?.title).toBe('P2 renamed')
    expect(
      (await api.session.listAcl('p2-member')).some((entry) => entry.target === '/granted/after')
    ).toBe(true)
    const state = readStateFile(mocks.files)
    expect(
      (state.sessions as Array<{ projectId?: string | null }>).filter(
        (session) => session.projectId === 'p1'
      )
    ).toEqual([])
    expect(await api.session.getById('root')).toBeNull()
    expect(await api.project.getById('p1')).toBeNull()
  })

  it('IDEL-IOS-03 persistStrict 失败回滚只还原本次删除相关行，不覆盖等待期间无关的新建/改名/unread/ACL；重试后两者都在且累计恰 1 次事件', async () => {
    seedAdmissionFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const stateBefore = mocks.files.get(STATE_FILE)
    const failure = new Error('ios-state write failed')
    const writeStarted = deferred<void>()
    const releaseWrite = deferred<void>()
    let holdStateWrite = true
    let failStateWrites = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE) {
        if (holdStateWrite) {
          holdStateWrite = false
          writeStarted.resolve()
          await releaseWrite.promise
          throw failure
        }
        if (failStateWrites) throw failure
      }
      mocks.files.set(path, text)
    })

    const deleting = api.project.delete({ id: 'p1' })
    await writeStarted.promise
    expect(await isSettled(deleting)).toBe(false)
    expect(events).toEqual([])

    // 等待期间执行无关变更；session catalog 写入可完成，但所有 state 草稿未确认前不发布
    const createdPromise = api.session.create({ title: 'unrelated' })
    const renamePromise = api.session.updateTitle({ id: 'p2-member', title: 'P2 renamed' })
    const readPromise = api.session.markRead('p2-member')
    const aclPromise = api.session.grantAcl({
      id: 'p2-member',
      target: '/granted/extra',
      access: 'read'
    })
    await vi.waitFor(async () => {
      const list = await api.session.list()
      expect(list.some((session) => session.title === 'unrelated')).toBe(true)
    })
    const created = (await api.session.list()).find((session) => session.title === 'unrelated')!
    const unreadNewPromise = api.session.markUnread(created.id)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(
      (await api.session.listAcl('p2-member')).some((e) => e.target === '/granted/extra')
    ).toBe(false)
    expect(Object.keys(await api.session.unread())).not.toContain(created.id)
    expect(events).toEqual([])
    expect((await api.session.getById('p2-member'))?.title).toBe('P2 renamed')

    // 释放为失败：delete reject、0 事件，磁盘未变；无关 session catalog 写保留，state 写失败不假成功
    releaseWrite.resolve()
    await expect(deleting).rejects.toBe(failure)
    await expect(createdPromise).resolves.toBeTruthy()
    await expect(renamePromise).resolves.toEqual({ success: true })
    await expect(readPromise).resolves.toEqual({ success: false })
    await expect(aclPromise).resolves.toMatchObject({ success: false, entry: null })
    await expect(unreadNewPromise).resolves.toEqual({ success: false })
    expect(events).toEqual([])
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(await isSettled(createdPromise)).toBe(true)

    // 删除相关的行列/未读/ACL 恢复；失败 state 草稿不泄漏到 confirmed/磁盘
    expect((await api.session.getById('root'))?.projectId).toBe('p1')
    expect((await api.session.getById('child'))?.projectId).toBe('p1')
    expect((await api.session.getById('child'))?.parentId).toBe('root')
    const unreadAfterFailure = Object.keys(await api.session.unread())
    expect(unreadAfterFailure).toEqual(
      expect.arrayContaining(['root', 'child', 'p2-member', 'bot'])
    )
    expect(unreadAfterFailure).not.toContain(created.id)
    expect(
      (await api.session.listAcl('root')).some(
        (entry) => entry.sessionId === 'root' && entry.source === 'user'
      )
    ).toBe(true)
    expect(
      (await api.session.listAcl('child')).some(
        (entry) => entry.sessionId === 'child' && entry.source === 'user'
      )
    ).toBe(true)
    // 等待期间的无关 session catalog 变更保留
    expect((await api.session.getById(created.id))?.title).toBe('unrelated')
    expect((await api.session.getById(created.id))?.projectId).toBeNull()
    expect((await api.session.getById('p2-member'))?.title).toBe('P2 renamed')
    expect(
      (await api.session.listAcl('p2-member')).some((entry) => entry.target === '/granted/extra')
    ).toBe(false)
    // p2 / bot 原样
    expect((await api.project.getById('p2'))?.id).toBe('p2')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/work/p1')
    expect((await api.project.getById('p1'))?.id).toBe('p1')

    // 恢复写入后显式重试此前失败的 markRead/grantAcl/markUnread：确认成功才落盘
    failStateWrites = false
    await expect(api.session.markRead('p2-member')).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({
        id: 'p2-member',
        target: '/granted/extra',
        access: 'read'
      })
    ).resolves.toMatchObject({ success: true })
    await expect(api.session.markUnread(created.id)).resolves.toEqual({ success: true })
    const retriedState = readStateFile(mocks.files)
    expect(retriedState.unreadSessionIds).not.toContain('p2-member')
    expect(retriedState.unreadSessionIds).toContain(created.id)
    expect(
      (retriedState.aclEntries as Array<{ sessionId: string; target: string }>).some(
        (entry) => entry.sessionId === 'p2-member' && entry.target === '/granted/extra'
      )
    ).toBe(true)

    // 重试删除成功：state 同时包含无关变更、重试结果与本次删除效果，恰 1 次事件
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    const state = readStateFile(mocks.files)
    const sessions = state.sessions as Array<{
      id: string
      title: string
      projectId?: string | null
    }>
    expect(sessions.map((session) => session.id)).not.toContain('root')
    expect(sessions.map((session) => session.id)).not.toContain('child')
    expect(sessions.find((session) => session.id === created.id)?.title).toBe('unrelated')
    expect(sessions.find((session) => session.id === 'p2-member')?.title).toBe('P2 renamed')
    expect(sessions.find((session) => session.id === 'bot')?.id).toBe('bot')
    expect(state.unreadSessionIds).not.toContain('root')
    expect(state.unreadSessionIds).not.toContain('child')
    expect(state.unreadSessionIds).not.toContain('p2-member')
    expect(state.unreadSessionIds).toContain(created.id)
    const acl = state.aclEntries as Array<{ sessionId: string; target: string }>
    expect(acl.some((entry) => entry.sessionId === 'root')).toBe(false)
    expect(acl.some((entry) => entry.sessionId === 'child')).toBe(false)
    expect(
      acl.some((entry) => entry.sessionId === 'p2-member' && entry.target === '/granted/extra')
    ).toBe(true)
    expect(await api.project.getById('p1')).toBeNull()
    off()
  })
})

describe('iOS project · 目标存在性与重载（final closure）', () => {
  function seedAdmissionFixture(): void {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
          makeSession('child', {
            projectId: 'p1',
            parentId: 'root',
            settings: { workingDirectory: '/work/p1' }
          }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/work/p1' }
          })
        ],
        unreadSessionIds: ['root', 'child', 'p2-member', 'bot'],
        aclEntries: [
          makeAclEntry('root', 1),
          makeAclEntry('child', 2),
          makeAclEntry('p2-member', 3),
          makeAclEntry('bot', 4)
        ]
      })
    )
    for (const id of ['root', 'child', 'p2-member', 'bot']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
  }

  it('ADM-IOS-PV-03 preview 整页 reload（同 files Map 新 host）：旧 id 新建/移入失败、无孤儿；无关写成功', async () => {
    seedAdmissionFixture()
    const first = await createApi()
    await expect(first.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(await first.project.getById('p1')).toBeNull()

    vi.resetModules()
    const reloaded = await createApi()
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')
    expect(await reloaded.project.getById('p1')).toBeNull()
    expect(readProjectsFile(mocks.files).map((project) => project.id)).toEqual(['p2'])
    expect(sessionsStateSessionProjectIdCount(mocks.files, 'p1')).toBe(0)

    await expect(reloaded.session.create({ projectId: 'p1' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    await expect(
      reloaded.session.updateProject({ id: 'p2-member', projectId: 'p1' })
    ).resolves.toEqual({ success: false })
    expect((await reloaded.session.getById('p2-member'))?.projectId).toBe('p2')
    expect(sessionsStateSessionProjectIdCount(mocks.files, 'p1')).toBe(0)

    // 无项目 / p2 创建、改名、unread、ACL、enabledTools 成功
    const noProject = await reloaded.session.create({ title: 'reload-no-project' })
    expect(noProject.projectId).toBeNull()
    const inP2 = await reloaded.session.create({ title: 'reload-p2', projectId: 'p2' })
    expect(inP2.projectId).toBe('p2')
    await expect(
      reloaded.session.updateTitle({ id: 'p2-member', title: 'Reload P2 renamed' })
    ).resolves.toEqual({ success: true })
    await expect(reloaded.session.markUnread('p2-member')).resolves.toEqual({ success: true })
    await expect(
      reloaded.session.grantAcl({ id: 'p2-member', target: '/granted/reload', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      reloaded.session.updateEnabledTools({ id: 'p2-member', enabledTools: [] })
    ).resolves.toEqual({ success: true })
    expect((await reloaded.session.getById('p2-member'))?.title).toBe('Reload P2 renamed')
    expect(
      (await reloaded.session.listAcl('p2-member')).some(
        (entry) => entry.target === '/granted/reload'
      )
    ).toBe(true)
    expect(readSessionsFile(mocks.files).filter((session) => session.projectId === 'p1')).toEqual(
      []
    )
  })

  it('ADM-IOS-PV-04 legacy 孤儿迁出成功；目标不存在/删除中失败；delete 挂起期间来源 p1 迁出失败', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          }),
          makeSession('orphan-null', { projectId: 'gone' }),
          makeSession('orphan-p2', { projectId: 'gone' })
        ]
      })
    )
    for (const id of ['root', 'p2-member']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const configEvents: AppEvent[] = []
    const offAll = api.events.subscribe((event) => configEvents.push(event))

    // ① legacy 孤儿迁出到 null / 真实 p2 成功并落盘
    await expect(
      api.session.updateProject({ id: 'orphan-null', projectId: null })
    ).resolves.toEqual({ success: true })
    expect((await api.session.getById('orphan-null'))?.projectId).toBeNull()
    expect(sessionsStateSessionProjectId(mocks.files, 'orphan-null')).toBeNull()
    await expect(api.session.updateProject({ id: 'orphan-p2', projectId: 'p2' })).resolves.toEqual({
      success: true
    })
    expect((await api.session.getById('orphan-p2'))?.projectId).toBe('p2')
    expect(sessionsStateSessionProjectId(mocks.files, 'orphan-p2')).toBe('p2')

    // ② 目标不存在返回 false，原归属不变
    await expect(
      api.session.updateProject({ id: 'p2-member', projectId: 'missing-project' })
    ).resolves.toEqual({ success: false })
    expect((await api.session.getById('p2-member'))?.projectId).toBe('p2')

    // ③ delete(p1) 挂起期间来源 p1 迁出失败
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.idebDelete.mockImplementation(async (name: string) => {
      if (name === 'shuvix-ios-session-root' && !gated) {
        gated = true
        started.resolve()
        await gate.promise
      }
      mocks.storageDeletes.push(name)
      mocks.storageNames.delete(name)
    })
    const deleting = api.project.delete({ id: 'p1' })
    await started.promise
    await expect(api.session.updateProject({ id: 'root', projectId: null })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateProject({ id: 'root', projectId: 'p2' })).resolves.toEqual({
      success: false
    })
    expect((await api.session.getById('root'))?.projectId).toBe('p1')
    expect(events).toEqual([])
    gate.resolve()
    await expect(deleting).resolves.toEqual({ success: true })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    off()
    offAll()
  })

  it('ADM-IOS-PV-05 公开 hidden 创建/移入拒绝（含形似）；内部 openNote 无 carrier 行仍创建并复用同一会话', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })]
      })
    )
    const api = await createApi()
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    await expect(api.session.create({ projectId: KNOWLEDGE_PROJECT_ID })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    const beforeCount = readSessionsFile(mocks.files).length
    // 空 / 纯空白 projectId 不得落盘
    for (const bad of ['', '   ']) {
      await expect(
        api.session.create({ projectId: bad, title: 'EMPTY-PROJECT-ID' }),
        JSON.stringify(bad)
      ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    }
    expect(
      readSessionsFile(mocks.files).some((session) => session.title === 'EMPTY-PROJECT-ID')
    ).toBe(false)
    expect(readSessionsFile(mocks.files).length).toBe(beforeCount)
    const lookalikes = [
      KNOWLEDGE_BUILTIN_PROJECT_ID,
      REGISTRY_NOTE_PROJECT_IDS.bot,
      '__bots',
      '__knowledge__fake',
      '__KNOWLEDGE__',
      ' __knowledge__ ',
      '__daily'
    ]
    for (const target of lookalikes) {
      await expect(
        api.session.updateProject({ id: 'temp', projectId: target }),
        target
      ).resolves.toEqual({ success: false })
    }
    expect((await api.session.getById('temp'))?.projectId).toBeNull()
    expect(readSessionsFile(mocks.files).length).toBe(beforeCount)
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([])
    expect(projectEvents(events)).toEqual([])

    // 内部 openNote：无 carrier 行也能打开，并复用同一会话
    const firstNote = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    const secondNote = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    expect(secondNote.id).toBe(firstNote.id)
    const notes = readSessionsFile(mocks.files).filter(
      (session) =>
        (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
        'ios-builtin://knowledge/guide.md'
    )
    expect(notes).toHaveLength(1)
    expect(notes[0]!.id).toBe(firstNote.id)
    expect([KNOWLEDGE_BUILTIN_PROJECT_ID, KNOWLEDGE_PROJECT_ID, null]).toContain(
      notes[0]!.projectId ?? null
    )

    const firstBotNote = await api.bot.openNote({ fileName: 'helper.md', title: 'Helper' })
    const secondBotNote = await api.bot.openNote({ fileName: 'helper.md', title: 'Helper' })
    expect(secondBotNote.id).toBe(firstBotNote.id)
    const botNotes = readSessionsFile(mocks.files).filter(
      (session) =>
        (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
        'ios-builtin://bot/helper'
    )
    expect(botNotes).toHaveLength(1)
    expect(botNotes[0]!.id).toBe(firstBotNote.id)
    off()
  })

  it('OLD-IOS-NOTE-01 旧内建笔记（projectId:null + notebookPath / 已挂隐藏 id 无行）重开与 reload 后复用原 id，无重复', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'p1', name: 'P1', path: '/work/p1' })])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('old-null', {
            title: 'Old Guide',
            settings: { notebookPath: 'ios-builtin://knowledge/old-guide.md' }
          }),
          makeSession('old-hidden', {
            title: 'Hidden Guide',
            projectId: KNOWLEDGE_BUILTIN_PROJECT_ID,
            settings: { notebookPath: 'ios-builtin://knowledge/hidden-guide.md' }
          })
        ]
      })
    )
    const api = await createApi()
    const first = await api.knowledge.openNote({ path: 'old-guide.md', title: 'Old Guide' })
    expect(first.id).toBe('old-null')
    const hiddenFirst = await api.knowledge.openNote({
      path: 'hidden-guide.md',
      title: 'Hidden Guide'
    })
    expect(hiddenFirst.id).toBe('old-hidden')
    const notesNow = readSessionsFile(mocks.files).filter((session) =>
      String(
        (session.settings as { notebookPath?: string } | undefined)?.notebookPath ?? ''
      ).startsWith('ios-builtin://knowledge/')
    )
    expect(notesNow.map((session) => session.id).sort()).toEqual(['old-hidden', 'old-null'])

    vi.resetModules()
    const reloaded = await createApi()
    const again = await reloaded.knowledge.openNote({ path: 'old-guide.md', title: 'Old Guide' })
    expect(again.id).toBe('old-null')
    const hiddenAgain = await reloaded.knowledge.openNote({
      path: 'hidden-guide.md',
      title: 'Hidden Guide'
    })
    expect(hiddenAgain.id).toBe('old-hidden')
    const notesAfter = readSessionsFile(mocks.files).filter((session) =>
      String(
        (session.settings as { notebookPath?: string } | undefined)?.notebookPath ?? ''
      ).startsWith('ios-builtin://knowledge/')
    )
    expect(notesAfter.map((session) => session.id).sort()).toEqual(['old-hidden', 'old-null'])
  })
})

describe('iOS project · 归属写落盘确认（B-PV final closure）', () => {
  function configChangedFor(events: AppEvent[], sessionId: string): AppEvent[] {
    return events.filter(
      (event) =>
        event.type === 'session.configChanged' &&
        (event as unknown as { sessionId?: string }).sessionId === sessionId
    )
  }

  it('B-PV-01 updateProject 落盘失败：返回 false、内存与磁盘回到 P、无 configChanged、失败后重试成功恰一次事件', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'P', name: 'P', path: '/work/P' }),
      makeProject({ id: 'Q', name: 'Q', path: '/work/Q' })
    ])
    writeStateFile(mocks.files, makeState({ sessions: [makeSession('S', { projectId: 'P' })] }))
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const failure = new Error('state write failed for S->Q')
    let failedWrites = 0
    let fail = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (
        path === SESSIONS_FILE &&
        fail &&
        parsedSessionsText(text).find((session) => session.id === 'S')?.projectId === 'Q'
      ) {
        failedWrites += 1
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.session.updateProject({ id: 'S', projectId: 'Q' })).resolves.toEqual({
      success: false
    })
    expect(failedWrites).toBe(1)
    expect((await api.session.getById('S'))?.projectId).toBe('P')
    expect(sessionsStateSessionProjectId(mocks.files, 'S')).toBe('P')
    expect(configChangedFor(events, 'S')).toEqual([])
    expect(projectEvents(events)).toEqual([])

    fail = false
    await expect(api.session.updateProject({ id: 'S', projectId: 'Q' })).resolves.toEqual({
      success: true
    })
    expect((await api.session.getById('S'))?.projectId).toBe('Q')
    expect(sessionsStateSessionProjectId(mocks.files, 'S')).toBe('Q')
    expect(configChangedFor(events, 'S')).toHaveLength(1)
    expect(projectEvents(events)).toEqual([])
    off()

    vi.resetModules()
    const reloaded = await createApi()
    expect((await reloaded.session.getById('S'))?.projectId).toBe('Q')
  })

  it('B-PV-02 等待中的 updateProject 失败后释放：delete(P) 看到真实持久成员 S 并按生命周期清理，1 次 project.changed、reload 无残留', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'P', name: 'P', path: '/work/P' }),
      makeProject({ id: 'Q', name: 'Q', path: '/work/Q' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [makeSession('S', { projectId: 'P', settings: { workingDirectory: '/work/P' } })]
      })
    )
    mocks.storageNames.add('shuvix-ios-session-S')
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const failure = new Error('state write failed for S->Q')
    const writeStarted = deferred<void>()
    const releaseWrite = deferred<void>()
    let gated = false
    let failedWrites = 0
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (
        path === SESSIONS_FILE &&
        !gated &&
        parsedSessionsText(text).find((session) => session.id === 'S')?.projectId === 'Q'
      ) {
        gated = true
        writeStarted.resolve()
        await releaseWrite.promise
        failedWrites += 1
        throw failure
      }
      mocks.files.set(path, text)
    })

    const updating = api.session.updateProject({ id: 'S', projectId: 'Q' })
    await writeStarted.promise
    const deleting = api.project.delete({ id: 'P' })
    await vi.waitFor(async () => {
      expect(await isSettled(deleting)).toBe(false)
    })
    expect(mocks.sessionDeletes).toEqual([])
    expect(await isSettled(updating)).toBe(false)
    expect(events).toEqual([])

    releaseWrite.resolve()
    await expect(updating).resolves.toEqual({ success: false })
    expect(failedWrites).toBe(1)
    await expect(deleting).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['S'])
    expect(await api.session.getById('S')).toBeNull()
    expect(await api.project.getById('P')).toBeNull()
    expect((await api.project.getById('Q'))?.id).toBe('Q')
    expect(configChangedFor(events, 'S')).toEqual([])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(sessionsStateSession(mocks.files, 'S')).toBeUndefined()
    expect(sessionsStateSessionProjectIdCount(mocks.files, 'P')).toBe(0)
    off()

    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.project.getById('P')).toBeNull()
    expect(await reloaded.session.getById('S')).toBeNull()
    expect((await reloaded.project.getById('Q'))?.id).toBe('Q')
    expect(sessionsStateSessionProjectIdCount(mocks.files, 'P')).toBe(0)
  })

  it('B-PV-03 等待期间无关改名/unread/ACL/无项目新建保留；同会话排队的较新成功归属不被旧 rollback 覆盖', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'P', name: 'P', path: '/work/P' }),
      makeProject({ id: 'Q', name: 'Q', path: '/work/Q' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('S', { projectId: 'P' }),
          makeSession('U', { projectId: 'Q', title: 'U' })
        ]
      })
    )
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const failure = new Error('first update fails')
    const writeStarted = deferred<void>()
    const releaseWrite = deferred<void>()
    let gated = false
    let failOnce = true
    let gatedWriteText: string | undefined
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (
        path === SESSIONS_FILE &&
        failOnce &&
        parsedSessionsText(text).find((session) => session.id === 'S')?.projectId === 'Q'
      ) {
        if (!gated) {
          gated = true
          gatedWriteText = text
          writeStarted.resolve()
          await releaseWrite.promise
        }
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    const first = api.session.updateProject({ id: 'S', projectId: 'Q' })
    await writeStarted.promise
    // Pending writes are not exposed publicly while the first write is held.
    expect((await api.session.getById('S'))?.projectId).toBe('P')
    expect((await api.session.getById('U'))?.title).toBe('U')
    expect((await api.session.list()).some((session) => session.title === 'NO-PROJECT')).toBe(false)
    expect(gatedWriteText).not.toContain('U renamed')
    expect(gatedWriteText).not.toContain('NO-PROJECT')
    const rename = api.session.updateTitle({ id: 'U', title: 'U renamed' })
    const unread = api.session.markUnread('U')
    const acl = api.session.grantAcl({
      id: 'U',
      target: '/granted/u2',
      access: 'read'
    })
    const created = api.session.create({ title: 'NO-PROJECT' })
    const second = api.session.updateProject({ id: 'S', projectId: 'Q' })

    // Unread/ACL are independent JSON metadata and must be visible/persisted before release;
    // same-slot rename/create stay committed-only until the catalog write can proceed.
    await expect(unread).resolves.toEqual({ success: true })
    await expect(acl).resolves.toMatchObject({ success: true })
    expect(Object.keys(await api.session.unread())).toContain('U')
    expect((await api.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')).toBe(
      true
    )
    const stateWhileGated = readStateFile(mocks.files)
    expect(stateWhileGated.unreadSessionIds).toContain('U')
    expect(
      (stateWhileGated.aclEntries as Array<{ sessionId: string; target: string }>).some(
        (entry) => entry.sessionId === 'U' && entry.target === '/granted/u2'
      )
    ).toBe(true)
    expect(await isSettled(rename)).toBe(false)
    expect(await isSettled(created)).toBe(false)
    expect(await isSettled(second)).toBe(false)

    releaseWrite.resolve()
    const [firstResult, secondResult] = await Promise.all([first, second])
    await expect(rename).resolves.toEqual({ success: true })
    await expect(created).resolves.toMatchObject({ title: 'NO-PROJECT' })
    await Promise.all([unread, acl])
    expect(firstResult).toEqual({ success: false })
    expect(secondResult).toEqual({ success: true })
    expect((await api.session.getById('S'))?.projectId).toBe('Q')
    expect(sessionsStateSessionProjectId(mocks.files, 'S')).toBe('Q')
    expect((await api.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await api.session.unread())).toContain('U')
    expect((await api.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')).toBe(
      true
    )
    expect((await api.session.list()).some((session) => session.title === 'NO-PROJECT')).toBe(true)
    expect(configChangedFor(events, 'S')).toHaveLength(1)
    expect(projectEvents(events)).toEqual([])
    off()

    vi.resetModules()
    const reloaded = await createApi()
    expect((await reloaded.session.getById('S'))?.projectId).toBe('Q')
    expect((await reloaded.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await reloaded.session.unread())).toContain('U')
    expect(
      (await reloaded.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')
    ).toBe(true)
    expect((await reloaded.session.list()).some((session) => session.title === 'NO-PROJECT')).toBe(
      true
    )
  })

  it('B-PV-04 create 非空项目：写失败必须 reject 且移除未确认成员；挂起时未落盘前不 resolve', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'P', name: 'P', path: '/work/P' })])
    writeStateFile(mocks.files, makeState())
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const failure = new Error('create write failed')
    let failedWrites = 0
    let failCreate = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failCreate) {
        if (
          parsedSessionsText(text).some(
            (session) => session.title === 'B-create' && session.projectId === 'P'
          )
        ) {
          failCreate = false
          failedWrites += 1
          throw failure
        }
      }
      mocks.files.set(path, text)
    })

    await expect(api.session.create({ title: 'B-create', projectId: 'P' })).rejects.toBe(failure)
    expect(failedWrites).toBe(1)
    expect((await api.session.list()).some((session) => session.title === 'B-create')).toBe(false)
    expect(readSessionsFile(mocks.files).some((session) => session.title === 'B-create')).toBe(
      false
    )
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([])

    await expect(api.session.create({ title: 'B-create', projectId: 'P' })).resolves.toMatchObject({
      title: 'B-create',
      projectId: 'P'
    })
    expect(
      readSessionsFile(mocks.files).some(
        (session) => session.title === 'B-create' && session.projectId === 'P'
      )
    ).toBe(true)

    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (
        path === SESSIONS_FILE &&
        !gated &&
        parsedSessionsText(text).some(
          (session) => session.title === 'B-gated' && session.projectId === 'P'
        )
      ) {
        gated = true
        started.resolve()
        await gate.promise
      }
      mocks.files.set(path, text)
    })
    const creating = api.session.create({ title: 'B-gated', projectId: 'P' })
    await started.promise
    expect(await isSettled(creating)).toBe(false)
    expect(readSessionsFile(mocks.files).some((session) => session.title === 'B-gated')).toBe(false)
    gate.resolve()
    await expect(creating).resolves.toMatchObject({ title: 'B-gated', projectId: 'P' })
    expect(readSessionsFile(mocks.files).some((session) => session.title === 'B-gated')).toBe(true)
    off()
  })

  it('B-PV-05 内建笔记 reuse 归属写失败：明确失败、恢复 null、无重复/无 configChanged；重试成功；新笔记创建失败无孤儿', async () => {
    writeProjectsFile(mocks.files, [makeProject({ id: 'P', name: 'P', path: '/work/P' })])
    writeStateFile(mocks.files, makeState())
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    const note = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    await expect(api.session.updateProject({ id: note.id, projectId: null })).resolves.toEqual({
      success: true
    })
    expect((await api.session.getById(note.id))?.projectId).toBeNull()
    expect(sessionsStateSessionProjectId(mocks.files, note.id)).toBeNull()
    events.length = 0

    const failure = new Error('note reuse write failed')
    let failedWrites = 0
    let failReuse = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failReuse) {
        const current = parsedSessionsText(text).find((session) => session.id === note.id)
        if (current?.projectId === KNOWLEDGE_BUILTIN_PROJECT_ID) {
          failReuse = false
          failedWrites += 1
          throw failure
        }
      }
      mocks.files.set(path, text)
    })

    await expect(api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })).rejects.toBe(failure)
    expect(failedWrites).toBe(1)
    expect((await api.session.getById(note.id))?.projectId).toBeNull()
    expect(sessionsStateSessionProjectId(mocks.files, note.id)).toBeNull()
    expect(
      readSessionsFile(mocks.files).filter(
        (session) =>
          (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
          'ios-builtin://knowledge/guide.md'
      )
    ).toHaveLength(1)
    expect(configChangedFor(events, note.id)).toEqual([])
    expect(projectEvents(events)).toEqual([])

    const reused = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    expect(reused.id).toBe(note.id)
    expect((await api.session.getById(note.id))?.projectId).toBe(KNOWLEDGE_BUILTIN_PROJECT_ID)
    expect(sessionsStateSessionProjectId(mocks.files, note.id)).toBe(KNOWLEDGE_BUILTIN_PROJECT_ID)
    expect(
      readSessionsFile(mocks.files).filter(
        (session) =>
          (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
          'ios-builtin://knowledge/guide.md'
      )
    ).toHaveLength(1)

    const createFailure = new Error('new note write failed')
    let failNew = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failNew) {
        const created = parsedSessionsText(text).find(
          (session) =>
            (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
            'ios-builtin://knowledge/fail-new.md'
        )
        if (created) {
          failNew = false
          throw createFailure
        }
      }
      mocks.files.set(path, text)
    })
    await expect(api.knowledge.openNote({ path: 'fail-new.md' })).rejects.toBe(createFailure)
    expect(
      (await api.session.list()).some(
        (session) =>
          (session as { settings?: { notebookPath?: string } }).settings?.notebookPath ===
          'ios-builtin://knowledge/fail-new.md'
      )
    ).toBe(false)
    expect(
      readSessionsFile(mocks.files).some(
        (session) =>
          (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
          'ios-builtin://knowledge/fail-new.md'
      )
    ).toBe(false)
    const createdAfterRetry = await api.knowledge.openNote({ path: 'fail-new.md' })
    expect(createdAfterRetry.id).toBeTruthy()
    expect(
      readSessionsFile(mocks.files).filter(
        (session) =>
          (session.settings as { notebookPath?: string } | undefined)?.notebookPath ===
          'ios-builtin://knowledge/fail-new.md'
      )
    ).toHaveLength(1)
    off()
  })
})

describe('iOS project · 路径更新挂起与复合失败（C1/C2 preview）', () => {
  function seedPathPendingFixture(): void {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'p1', name: 'P1', path: '/old/root' }),
      makeProject({ id: 'p2', name: 'P2', path: '/other' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('member', {
            projectId: 'p1',
            settings: { workingDirectory: '/old/root' }
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/root' }
          }),
          makeSession('bot-child', {
            parentId: 'bot',
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/root' }
          }),
          makeSession('other-bot', {
            settings: { bot: 'other', workProject: 'p2', workingDirectory: '/other' }
          }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })
        ]
      })
    )
  }

  it('IOS-PATH-PEND-01 失败分支：挂起期间公开 workingDirectory 与 settings.workingDirectory 都旧；失败后仍旧、0 事件', async () => {
    seedPathPendingFixture()
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const failure = new Error('state bot write failed')
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && !gated) {
        const bot = parsedSessionsText(text).find((session) => session.id === 'bot')
        if (bot?.settings?.workingDirectory === '/new/root') {
          gated = true
          started.resolve()
          await gate.promise
          throw failure
        }
      }
      mocks.files.set(path, text)
    })

    const updating = api.project.update({ id: 'p1', path: '/new/root' })
    await started.promise
    expect(await isSettled(updating)).toBe(false)
    expect(projectPathInFile(mocks.files, 'p1')).toBe('/new/root')
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
      const listed = (await api.session.list()).find((session) => session.id === id) as
        | { workingDirectory?: string; settings: { workingDirectory?: string } }
        | undefined
      expect(listed?.workingDirectory, id).toBe('/old/root')
      expect(listed?.settings.workingDirectory, id).toBe('/old/root')
    }
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/old/root')
    expect((await api.session.getById('other-bot'))?.workingDirectory).toBe('/other')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect(sessionsStateSessionWorkingDirectory(mocks.files, 'bot')).toBe('/old/root')
    expect(events).toEqual([])

    gate.resolve()
    await expect(updating).rejects.toBe(failure)
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect(projectPathInFile(mocks.files, 'p1')).toBe('/old/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
    }
    expect(sessionsStateSessionWorkingDirectory(mocks.files, 'bot')).toBe('/old/root')
    expect(projectEvents(events)).toEqual([])
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([])
    off()
  })

  it('IOS-PATH-PEND-01 成功分支：挂起期间两处目录都旧，成功后两处都新且恰 1 次 project.changed；回调内 state 为新', async () => {
    seedPathPendingFixture()
    const api = await createApi()
    const projectEventsList: AppEvent[] = []
    const callbackStates: string[] = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      projectEventsList.push(event)
      callbackStates.push(mocks.files.get(SESSIONS_FILE) ?? '')
    })
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && !gated) {
        const bot = parsedSessionsText(text).find((session) => session.id === 'bot')
        if (bot?.settings?.workingDirectory === '/new/root') {
          gated = true
          started.resolve()
          await gate.promise
        }
      }
      mocks.files.set(path, text)
    })

    const updating = api.project.update({ id: 'p1', path: '/new/root' })
    await started.promise
    expect(await isSettled(updating)).toBe(false)
    expect(projectPathInFile(mocks.files, 'p1')).toBe('/new/root')
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
    }
    expect(projectEventsList).toEqual([])

    gate.resolve()
    await expect(updating).resolves.toEqual({ success: true })
    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/new/root')
      expect(info?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('other-bot'))?.workingDirectory).toBe('/other')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect(sessionsStateSessionWorkingDirectory(mocks.files, 'bot')).toBe('/new/root')
    expect(projectEvents(projectEventsList)).toEqual([{ type: 'project.changed' }])
    expect(callbackStates).toHaveLength(1)
    expect(
      (
        parsedSessionsText(callbackStates[0]!).find((session) => session.id === 'bot')?.settings as
          | { workingDirectory?: string }
          | undefined
      )?.workingDirectory
    ).toBe('/new/root')
    off()
  })

  it('SNAP-IOS-06 复合失败（state 写失败 + projects 补偿失败）：ProjectUpdateCommitError、项目新/bot 旧/0 事件；reload 同路径重试真正同步并恰 1 次事件', async () => {
    seedPathPendingFixture()
    const api = await createApi()
    const { ProjectUpdateCommitError } = await import('@shuvix/app-storage')
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const stateFailure = new Error('state snapshot write failed')
    const projectsFailure = new Error('projects compensation write failed')
    let failState = true
    let failCompensation = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failState) {
        const bot = parsedSessionsText(text).find((session) => session.id === 'bot')
        if (bot?.settings?.workingDirectory === '/new/root') {
          failState = false
          throw stateFailure
        }
      }
      if (path === PROJECTS_FILE && failCompensation) {
        const rows = JSON.parse(text) as Array<{ id: string; path?: string }>
        if (rows.find((row) => row.id === 'p1')?.path === '/old/root') {
          failCompensation = false
          throw projectsFailure
        }
      }
      mocks.files.set(path, text)
    })

    const err: unknown = await api.project
      .update({ id: 'p1', path: '/new/root' })
      .catch((error) => error)
    expect(err).toBeInstanceOf(ProjectUpdateCommitError)
    expect((err as { projectId?: string }).projectId).toBe('p1')
    expect((err as { committedPath?: string }).committedPath).toBe('/new/root')
    expect(((err as { cause?: Error }).cause as Error).message).toBe('state snapshot write failed')
    expect(projectPathInFile(mocks.files, 'p1')).toBe('/new/root')
    expect(sessionsStateSessionWorkingDirectory(mocks.files, 'bot')).toBe('/old/root')
    const botAfterFailure = await api.session.getById('bot')
    expect(botAfterFailure?.workingDirectory).toBe('/old/root')
    expect(botAfterFailure?.settings.workingDirectory).toBe('/old/root')
    expect(projectEvents(events)).toEqual([])
    off()

    vi.resetModules()
    const reloaded = await createApi()
    expect((await reloaded.project.getById('p1'))?.path).toBe('/new/root')
    expect(projectPathInFile(mocks.files, 'p1')).toBe('/new/root')
    const reloadedBot = await reloaded.session.getById('bot')
    expect(reloadedBot?.workingDirectory).toBe('/old/root')
    expect(reloadedBot?.settings.workingDirectory).toBe('/old/root')
    const reloadedEvents: AppEvent[] = []
    const callbackStates: string[] = []
    const offReloaded = reloaded.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      reloadedEvents.push(event)
      callbackStates.push(mocks.files.get(SESSIONS_FILE) ?? '')
    })
    await expect(reloaded.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    const repairedBot = await reloaded.session.getById('bot')
    expect(repairedBot?.workingDirectory).toBe('/new/root')
    expect(repairedBot?.settings.workingDirectory).toBe('/new/root')
    expect(sessionsStateSessionWorkingDirectory(mocks.files, 'bot')).toBe('/new/root')
    expect(projectEvents(reloadedEvents)).toEqual([{ type: 'project.changed' }])
    expect(callbackStates).toHaveLength(1)
    expect(
      (
        parsedSessionsText(callbackStates[0]!).find((session) => session.id === 'bot')?.settings as
          | { workingDirectory?: string }
          | undefined
      )?.workingDirectory
    ).toBe('/new/root')

    await expect(reloaded.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(reloadedEvents)).toHaveLength(1)

    await expect(reloaded.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(projectEvents(reloadedEvents)).toHaveLength(2)
    const botAfterDelete = await reloaded.session.getById('bot')
    expect(botAfterDelete?.workingDirectory).toBe('/new/root')
    expect(botAfterDelete?.settings.workingDirectory).toBe('/new/root')
    offReloaded()
  })
})

describe('iOS project · 并发元数据写事务边界（final closure）', () => {
  it('并发 project.delete(P) 与 session.delete(B)：先成功的 B 删除落盘不被未确认的 A 删除夹带；A 失败回滚保留项目与成员，重试恰 1 次 project.changed', async () => {
    writeProjectsFile(mocks.files, [
      makeProject({ id: 'P', name: 'P', path: '/work/P' }),
      makeProject({ id: 'Q', name: 'Q', path: '/work/Q' })
    ])
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('A', {
            projectId: 'P',
            title: 'A',
            settings: { workingDirectory: '/work/P' }
          }),
          makeSession('B', { projectId: null, title: 'B' }),
          makeSession('U', {
            projectId: 'Q',
            title: 'U',
            settings: { workingDirectory: '/work/Q' }
          })
        ],
        unreadSessionIds: ['A', 'B', 'U'],
        aclEntries: [makeAclEntry('A', 1), makeAclEntry('B', 2), makeAclEntry('U', 3)]
      })
    )
    for (const id of ['A', 'B', 'U']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const bReady = deferred<void>()
    const bGate = deferred<void>()
    const aReady = deferred<void>()
    const aGate = deferred<void>()
    mocks.afterDelete = async (sessionId: string) => {
      if (sessionId === 'B') {
        bReady.resolve()
        await bGate.promise
      } else if (sessionId === 'A') {
        aReady.resolve()
        await aGate.promise
      }
    }
    const failure = new Error('second metadata write failed')
    let failedWrites = 0
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE) {
        const hasA = parsedSessionsText(text).some((session) => session.id === 'A')
        if (!hasA) {
          failedWrites += 1
          throw failure
        }
      }
      mocks.files.set(path, text)
    })

    const deletingProject = api.project.delete({ id: 'P' })
    const deletingB = api.session.delete('B')
    await Promise.all([bReady.promise, aReady.promise])
    expect(await isSettled(deletingB)).toBe(false)
    expect(await isSettled(deletingProject)).toBe(false)

    // 先交付 B 的转写删除回调并让它的元数据写成功
    bGate.resolve()
    await expect(deletingB).resolves.toEqual({ success: true })
    expect(await api.session.getById('B')).toBeNull()
    expect((await api.session.getById('A'))?.projectId).toBe('P')
    expect(readSessionsFile(mocks.files).map((session) => session.id)).toEqual(['A', 'U'])
    expect(projectEvents(events)).toEqual([])

    // 等待期间无关改写：A 的未确认删除失败回滚不得覆盖这些变化
    await expect(api.session.updateTitle({ id: 'U', title: 'U renamed' })).resolves.toEqual({
      success: true
    })
    await expect(api.session.markRead('U')).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({ id: 'U', target: '/granted/u2', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    expect((await api.session.getById('U'))?.title).toBe('U renamed')

    // 交付 A 的回调：其元数据写失败 -> A 回滚保留、项目保留、0 project.changed
    aGate.resolve()
    await expect(deletingProject).rejects.toBe(failure)
    expect(failedWrites).toBe(1)
    expect((await api.session.getById('A'))?.projectId).toBe('P')
    expect((await api.project.getById('P'))?.id).toBe('P')
    expect(sessionsStateSessionProjectId(mocks.files, 'A')).toBe('P')
    expect(sessionsStateSession(mocks.files, 'B')).toBeUndefined()
    expect((await api.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await api.session.unread())).not.toContain('U')
    expect((await api.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')).toBe(
      true
    )
    expect(projectEvents(events)).toEqual([])
    off()

    // reload 后与失败后的最终内存一致：B 删除已落盘，A / P 保留，U 变更保留
    vi.resetModules()
    const reloaded = await createApi()
    mocks.afterDelete = undefined
    expect(await reloaded.session.getById('B')).toBeNull()
    expect((await reloaded.session.getById('A'))?.projectId).toBe('P')
    expect((await reloaded.project.getById('P'))?.id).toBe('P')
    expect((await reloaded.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await reloaded.session.unread())).not.toContain('U')
    expect(
      (await reloaded.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')
    ).toBe(true)
    expect(readSessionsFile(mocks.files).map((session) => session.id)).toEqual(['A', 'U'])

    // 重试删除项目成功：恰 1 次 project.changed，A 与 P 清理，U 保留
    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    const retryEvents: AppEvent[] = []
    const offRetry = reloaded.events.subscribe((event) => retryEvents.push(event))
    await expect(reloaded.project.delete({ id: 'P' })).resolves.toEqual({ success: true })
    expect(projectEvents(retryEvents)).toEqual([{ type: 'project.changed' }])
    expect(await reloaded.session.getById('A')).toBeNull()
    expect(await reloaded.project.getById('P')).toBeNull()
    expect((await reloaded.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await reloaded.session.unread())).not.toContain('U')
    expect(
      (await reloaded.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')
    ).toBe(true)
    expect(sessionsStateSessionProjectIdCount(mocks.files, 'P')).toBe(0)
    expect(readSessionsFile(mocks.files).map((session) => session.id)).toEqual(['U'])
    offRetry()
  })
})
