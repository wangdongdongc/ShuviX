import { existsSync } from 'node:fs'
import type { Project } from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { IOS_HOST_CAPABILITIES } from '@shuvix/chat-protocol/hostCapabilities'
import { KNOWLEDGE_BUILTIN_PROJECT_ID, KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import {
  PROJECTS_FILE,
  STATE_FILE,
  captureProjectSnapshot,
  isSettled,
  makeAclEntry,
  makeProject,
  makeSession,
  makeState,
  readStateFile,
  stateSession,
  stateSessionProjectId,
  stateSessionProjectIdCount,
  stateSessionWorkingDirectory,
  stateSessions,
  publicSettingsParams,
  subscribeProjectChanges,
  unsupportedProjectParams,
  writeProjectsFile,
  writeStateFile
} from './support/iosProjectFixtures'
import { deferred, NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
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
    native: true,
    files,
    sessionDeletes,
    hosts: [] as unknown[],
    afterDelete: undefined as undefined | ((sessionId: string) => Promise<void> | void),
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
    driver,
    rpc: {
      open: vi.fn(),
      close: vi.fn(),
      exec: vi.fn(),
      run: vi.fn(),
      query: vi.fn(),
      exists: vi.fn(),
      delete: vi.fn(),
      reset: vi.fn(),
      getRedactionKey: vi.fn()
    },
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
      sessionDeletes.length = 0
      this.hosts.length = 0
      this.afterDelete = undefined
      this.native = true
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
      this.idebOpen.mockImplementation(async () => ({}))
      this.idebDelete.mockImplementation(async () => undefined)
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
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

let harness: NodeSqliteRpcHarness

function installNodeBackend(current: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => current.open(options))
  mocks.rpc.close.mockImplementation((options) => current.close(options))
  mocks.rpc.exec.mockImplementation((options) => current.exec(options))
  mocks.rpc.run.mockImplementation((options) => current.run(options))
  mocks.rpc.query.mockImplementation((options) => current.query(options))
  mocks.rpc.exists.mockImplementation((options) => current.exists(options))
  mocks.rpc.delete.mockImplementation((options) => current.delete(options))
  mocks.rpc.reset.mockImplementation(async () => undefined)
  mocks.rpc.getRedactionKey.mockResolvedValue({ keyBase64: btoa('\0'.repeat(32)) })
}

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function openAppDatabase(): Promise<IosSqliteDatabase> {
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  return await openIosAppDatabase()
}

async function closeAppDatabase(): Promise<void> {
  await (await openAppDatabase()).close()
}

async function seedProjectRow(db: IosSqliteDatabase, project: Project): Promise<void> {
  await db.run(
    'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    project.id,
    project.name,
    project.path,
    project.systemPrompt,
    JSON.stringify(project.settings),
    project.archivedAt,
    project.createdAt,
    project.updatedAt
  )
}

async function seedSessionRow(
  db: IosSqliteDatabase,
  id: string,
  projectId: string | null
): Promise<void> {
  await db.run(
    'INSERT INTO sessions (id, title, projectId, settings, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    id,
    projectId,
    '{}',
    1000,
    1000
  )
}

function projectRows(): Array<Record<string, unknown>> {
  return harness.readRows(
    'shuvix.db',
    'SELECT id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt FROM projects ORDER BY id'
  )
}

function sessionRows(): Array<Record<string, unknown>> {
  return harness.readRows('shuvix.db', 'SELECT id, projectId FROM sessions ORDER BY id')
}

function isSqliteInteger(value: unknown): boolean {
  return typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value))
}

function projectEvents(events: Array<{ type: string }>): Array<{ type: string }> {
  return events.filter((event) => event.type === 'project.changed')
}

function observedSql(): string[] {
  return [
    ...mocks.rpc.exec.mock.calls.map(([options]) => String(options.sql)),
    ...mocks.rpc.run.mock.calls.map(([options]) => String(options.sql)),
    ...mocks.rpc.query.mock.calls.map(([options]) => String(options.sql))
  ]
}

beforeEach(async () => {
  vi.resetModules()
  mocks.reset()
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
})

afterEach(async () => {
  await harness.dispose()
})

describe('iOS project · native SQLite 隔离与 CRUD', () => {
  it('NAT-01 旧 JSON 隔离且不创建/读写 ios-projects.json', async () => {
    const legacyJson = JSON.stringify(
      [makeProject({ id: 'json-legacy', name: 'Json Legacy', path: '/json/legacy' })],
      null,
      2
    )
    mocks.files.set(PROJECTS_FILE, legacyJson)
    writeStateFile(
      mocks.files,
      makeState({ sessions: [makeSession('s1', { projectId: 'json-legacy' })] })
    )
    const api = await createApi()

    expect(await api.project.list()).toEqual([])
    expect(await api.project.listArchived()).toEqual([])
    expect(await api.project.getById('json-legacy')).toBeNull()
    const fields = await api.project.getKnownFields()
    expect(Object.keys(fields)).toEqual(['systemPrompt'])
    expect(api.app.capabilities).toEqual(IOS_HOST_CAPABILITIES)
    const touchedPaths = [...mocks.read.mock.calls, ...mocks.write.mock.calls].map(([path]) => path)
    expect(touchedPaths).not.toContain(PROJECTS_FILE)
    expect(mocks.rpc.exists.mock.calls.map(([options]) => options.path)).not.toContain(
      PROJECTS_FILE
    )
    expect(mocks.files.get(PROJECTS_FILE)).toBe(legacyJson)

    const created = await api.project.create({ path: '/native' })
    expect(created.id).toMatch(/^proj-/)
    expect(projectRows().map((row) => row.id)).toEqual([created.id])
    expect(mocks.files.get(PROJECTS_FILE)).toBe(legacyJson)
    expect(
      [...mocks.read.mock.calls, ...mocks.write.mock.calls].map(([path]) => path)
    ).not.toContain(PROJECTS_FILE)
    expect(await api.project.getById('json-legacy')).toBeNull()
    expect(mocks.idebOpen).not.toHaveBeenCalled()
    expect(mocks.idebDelete).not.toHaveBeenCalled()
  })

  it('NAT-01b native 项目操作全程不创建 ios-projects.json', async () => {
    const api = await createApi()
    const created = await api.project.create({ path: '/native' })
    await api.project.update({ id: created.id, name: 'Renamed' })
    await api.project.delete({ id: created.id })

    expect(mocks.files.has(PROJECTS_FILE)).toBe(false)
    expect(existsSync(harness.file(PROJECTS_FILE))).toBe(false)
    expect(mocks.read.mock.calls.map(([path]) => path)).not.toContain(PROJECTS_FILE)
    expect(mocks.write.mock.calls.map(([path]) => path)).not.toContain(PROJECTS_FILE)
    expect(mocks.rpc.exists.mock.calls.map(([options]) => options.path)).not.toContain(
      PROJECTS_FILE
    )
  })

  it('NAT-01c ios-state.projects 冲突忽略：不迁移/不覆盖/不写回，persist 后无 projects 键', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(
      db,
      makeProject({ id: 'db-project', name: 'DB', path: '/db', updatedAt: 2000 })
    )
    const jsonProject = makeProject({ id: 'json-project', name: 'JSON', path: '/json' })
    writeProjectsFile(mocks.files, [jsonProject])
    const projectsJsonBefore = mocks.files.get(PROJECTS_FILE)
    const legacy = makeProject({ id: 'legacy-project', name: 'Legacy', path: '/legacy' })
    writeStateFile(mocks.files, makeState({ projects: [legacy] }))
    const stateBefore = mocks.files.get(STATE_FILE)

    const api = await createApi()
    expect((await api.project.list()).map((project) => project.id)).toEqual(['db-project'])
    expect(await api.project.getById('legacy-project')).toBeNull()
    expect(await api.project.getById('json-project')).toBeNull()
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)

    const created = await api.project.create({ path: '/new' })
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(mocks.files.get(PROJECTS_FILE)).toBe(projectsJsonBefore)

    await api.session.create({ title: 'persist' })
    const persisted = readStateFile(mocks.files)
    expect(persisted).not.toHaveProperty('projects')
    expect(JSON.stringify(persisted)).not.toContain('legacy-project')
    expect((await api.project.list()).map((project) => project.id).sort()).toEqual(
      ['db-project', created.id].sort()
    )
    expect(mocks.read.mock.calls.map(([path]) => path)).not.toContain(PROJECTS_FILE)
    expect(mocks.write.mock.calls.map(([path]) => path)).not.toContain(PROJECTS_FILE)
  })

  it('NAT-02 CRUD 落 shuvix.db projects 行（settings 文本、时间戳整数），每次变更 1 个事件且回调新值', async () => {
    const api = await createApi()
    let createdId: string | undefined
    const snapshots: Array<Promise<{ byId: Project | null; list: Project[] }>> = []
    const { events, off } = subscribeProjectChanges(api, () => {
      snapshots.push(
        (async () => {
          const list = await api.project.list()
          const target = createdId ?? list[0]?.id
          const byId = target ? await api.project.getById(target) : null
          return { byId, list }
        })()
      )
    })

    const created = await api.project.create({
      path: '/Users/me/Web App',
      systemPrompt: 'prompt',
      defaultAgent: 'work'
    })
    createdId = created.id
    expect(created.id).toMatch(/^proj-/)
    expect(created).toMatchObject({
      name: 'Web App',
      path: '/Users/me/Web App',
      systemPrompt: 'prompt',
      settings: { defaultAgent: 'work' },
      archivedAt: 0
    })
    expect(created.createdAt).toBe(created.updatedAt)
    expect(created.settings).not.toHaveProperty('enabledTools')
    expect(created.settings).not.toHaveProperty('knowledgeBases')
    expect(projectEvents(events)).toHaveLength(1)
    const createSnapshot = await snapshots[0]!
    expect(createSnapshot.byId).toEqual(created)
    expect(createSnapshot.list.map((project) => project.id)).toEqual([created.id])

    let rows = projectRows()
    expect(rows).toHaveLength(1)
    let row = rows[0]!
    expect(row.id).toBe(created.id)
    expect(typeof row.settings).toBe('string')
    expect(row.settings).toBe(JSON.stringify(created.settings))
    expect(JSON.parse(String(row.settings))).toEqual({
      defaultAgent: 'work'
    })
    expect(isSqliteInteger(row.archivedAt)).toBe(true)
    expect(Number(row.archivedAt)).toBe(0)
    expect(isSqliteInteger(row.createdAt)).toBe(true)
    expect(isSqliteInteger(row.updatedAt)).toBe(true)
    expect(Number(row.createdAt)).toBe(created.createdAt)
    expect(Number(row.updatedAt)).toBe(created.updatedAt)

    await expect(
      api.project.update({ id: created.id, name: 'Web App 2', systemPrompt: 'prompt 2' })
    ).resolves.toEqual({ success: true })
    const afterUpdate = (await api.project.getById(created.id))!
    expect(afterUpdate).toMatchObject({ name: 'Web App 2', systemPrompt: 'prompt 2' })
    expect(projectEvents(events)).toHaveLength(2)
    const updateSnapshot = await snapshots[1]!
    expect(updateSnapshot.byId?.name).toBe('Web App 2')
    expect(updateSnapshot.list.find((project) => project.id === created.id)?.name).toBe('Web App 2')
    row = projectRows()[0]!
    expect(row.name).toBe('Web App 2')
    expect(Number(row.updatedAt)).toBe(afterUpdate.updatedAt)

    mocks.rpc.run.mockClear()
    await expect(api.project.update({ id: created.id, name: afterUpdate.name })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(2)
    expect(mocks.rpc.run).not.toHaveBeenCalled()
    expect((await api.project.getById(created.id))?.updatedAt).toBe(afterUpdate.updatedAt)

    await expect(api.project.update({ id: created.id, archived: true })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(3)
    expect(await api.project.list()).toEqual([])
    expect((await api.project.listArchived()).map((project) => project.id)).toEqual([created.id])
    row = projectRows()[0]!
    expect(Number(row.archivedAt)).toBeGreaterThan(0)
    const archivedAt = Number(row.archivedAt)

    await expect(api.project.update({ id: created.id, archived: true })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(3)
    expect(Number(projectRows()[0]?.archivedAt)).toBe(archivedAt)

    await expect(api.project.update({ id: created.id, archived: false })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(4)
    expect(Number(projectRows()[0]?.archivedAt)).toBe(0)
    expect((await api.project.list()).map((project) => project.id)).toEqual([created.id])

    await expect(api.project.delete({ id: created.id })).resolves.toEqual({ success: true })
    expect(projectEvents(events)).toHaveLength(5)
    expect(await api.project.getById(created.id)).toBeNull()
    expect(projectRows()).toEqual([])
    const deleteSnapshot = await snapshots.at(-1)!
    expect(deleteSnapshot.byId).toBeNull()
    expect(deleteSnapshot.list).toEqual([])
    off()
  })
})

describe('iOS project · native 拒绝与未提交写', () => {
  it('NAT-03 拒绝零写 SQL 零事件，随后合法操作成功；update 拒绝同样零写零事件', async () => {
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)

    let index = 0
    for (const testCase of unsupportedProjectParams()) {
      mocks.rpc.run.mockClear()
      mocks.rpc.exec.mockClear()
      mocks.rpc.query.mockClear()
      const eventsBefore = events.length
      await expect(
        api.project.create({
          path: `/rejected/${index}`,
          ...testCase.params
        } as never),
        `create ${testCase.label}`
      ).rejects.toThrow(testCase.error)
      expect(mocks.rpc.run, testCase.label).not.toHaveBeenCalled()
      expect(mocks.rpc.exec, testCase.label).not.toHaveBeenCalled()
      expect(mocks.rpc.query, testCase.label).not.toHaveBeenCalled()
      expect(events.slice(eventsBefore), testCase.label).toEqual([])
      expect(projectRows(), testCase.label).toEqual([])
      index++
    }

    const created = await api.project.create({ path: '/ok' })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(projectRows().map((row) => row.id)).toEqual([created.id])

    for (const testCase of unsupportedProjectParams()) {
      mocks.rpc.run.mockClear()
      mocks.rpc.exec.mockClear()
      mocks.rpc.query.mockClear()
      const eventsBefore = events.length
      const beforeRows = projectRows()
      await expect(
        api.project.update({
          id: created.id,
          ...testCase.params
        } as never),
        `update ${testCase.label}`
      ).rejects.toThrow(testCase.error)
      expect(mocks.rpc.run, testCase.label).not.toHaveBeenCalled()
      expect(mocks.rpc.exec, testCase.label).not.toHaveBeenCalled()
      expect(projectRows(), testCase.label).toEqual(beforeRows)
      expect(events.slice(eventsBefore), testCase.label).toEqual([])
    }

    // 公开 settings 载荷统一拒绝：零写 SQL、零事件
    for (const testCase of publicSettingsParams()) {
      mocks.rpc.run.mockClear()
      mocks.rpc.exec.mockClear()
      mocks.rpc.query.mockClear()
      const eventsBefore = events.length
      const beforeRows = projectRows()
      await expect(
        api.project.create({ path: `/settings/${testCase.label}`, ...testCase.params } as never),
        `create ${testCase.label}`
      ).rejects.toThrow('Project settings cannot be set directly')
      await expect(
        api.project.update({ id: created.id, ...testCase.params } as never),
        `update ${testCase.label}`
      ).rejects.toThrow('Project settings cannot be set directly')
      expect(mocks.rpc.run, testCase.label).not.toHaveBeenCalled()
      expect(mocks.rpc.exec, testCase.label).not.toHaveBeenCalled()
      expect(projectRows(), testCase.label).toEqual(beforeRows)
      expect(events.slice(eventsBefore), testCase.label).toEqual([])
    }

    await expect(api.project.update({ id: created.id, name: 'OK' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(2)
    off()
  })

  it('NAT-03b 写未提交时 API 快照/SQL 旧、事件 0；提交后新且回调内新值', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'Old', path: '/work/p1' }))
    const api = await createApi()
    const snapshots: Array<Promise<{ byId: Project | null; list: Project[] }>> = []
    const { events, off } = subscribeProjectChanges(api, () => {
      snapshots.push(captureProjectSnapshot(api, 'p1'))
    })
    const started = deferred<void>()
    const release = deferred<void>()
    let blocked = true
    mocks.rpc.run.mockImplementation(async (options: { sql: string }) => {
      if (blocked && options.sql.startsWith('UPDATE projects')) {
        blocked = false
        started.resolve()
        await release.promise
      }
      return await harness.run(options as Parameters<typeof harness.run>[0])
    })

    const pending = api.project.update({ id: 'p1', name: 'New' })
    await started.promise

    expect(await isSettled(pending)).toBe(false)
    expect((await api.project.getById('p1'))?.name).toBe('Old')
    expect(projectRows()[0]?.name).toBe('Old')
    expect(events).toEqual([])

    release.resolve()
    await expect(pending).resolves.toEqual({ success: true })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(projectRows()[0]?.name).toBe('New')
    const snapshot = await snapshots[0]!
    expect(snapshot.byId?.name).toBe('New')
    expect(snapshot.list.find((project) => project.id === 'p1')?.name).toBe('New')
    off()
  })
})

describe('iOS project · native 删除事务', () => {
  function seedNativeDeleteFixture(includeSqlP1: boolean): Promise<void> {
    return (async () => {
      const db = await openAppDatabase()
      await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
      await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
      if (includeSqlP1) await seedSessionRow(db, 'sql-p1', 'p1')
      await seedSessionRow(db, 'sql-p2', 'p2')
      await seedSessionRow(db, 'sql-bot', null)
      writeStateFile(
        mocks.files,
        makeState({
          sessions: [
            makeSession('m1', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
            makeSession('m2', { projectId: 'p2', settings: { workingDirectory: '/work/p2' } }),
            makeSession('bot', {
              settings: {
                bot: 'helper',
                workProject: 'p1',
                workingDirectory: '/work/p1'
              }
            })
          ],
          unreadSessionIds: ['m1', 'm2', 'bot'],
          aclEntries: [makeAclEntry('m1', 1), makeAclEntry('m2', 2), makeAclEntry('bot', 3)]
        })
      )
      for (const id of ['m1', 'm2', 'bot']) {
        await harness.writeNativeFile(`sessions/${id}.sqlite`)
      }
    })()
  }

  it('NAT-04 项目删除只经宿主生命周期清理成员：SQL sessions 残留引用 p1 时 DAO 拒绝并保留项目/全部行；从不发出 DELETE FROM sessions', async () => {
    await seedNativeDeleteFixture(true)
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)

    await expect(api.project.delete({ id: 'p1' })).rejects.toThrow(
      'Project still has member sessions: p1'
    )

    expect(events).toEqual([])
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    expect(sessionRows()).toEqual([
      { id: 'sql-bot', projectId: null },
      { id: 'sql-p1', projectId: 'p1' },
      { id: 'sql-p2', projectId: 'p2' }
    ])
    expect(observedSql().filter((sql) => /DELETE\s+FROM\s+sessions/i.test(sql))).toEqual([])
    // 宿主生命周期清理了当前成员 m1（元数据 + 转写），bot / 其他项目保留
    expect(mocks.sessionDeletes).toEqual(['m1'])
    expect(existsSync(harness.file('sessions/m1.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/m2.sqlite'))).toBe(true)
    expect(existsSync(harness.file('sessions/bot.sqlite'))).toBe(true)
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'm2',
      'bot'
    ])
    expect(state.unreadSessionIds).toEqual(['m2', 'bot'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['m2', 'bot'])

    // 对应 SQL 行不再引用项目后，重试只删项目并恰发一次事件
    const connection = await harness.open({ path: 'shuvix.db', foreignKeys: true })
    await harness.run({
      connectionId: connection.connectionId,
      sql: 'UPDATE sessions SET projectId = NULL WHERE id = ?',
      values: ['sql-p1']
    })
    await harness.close({ connectionId: connection.connectionId })
    mocks.sessionDeletes.length = 0
    mocks.rpc.exec.mockClear()
    mocks.rpc.run.mockClear()
    mocks.rpc.query.mockClear()
    const snapshots: Array<Promise<Project | null>> = []
    const retry = subscribeProjectChanges(api, () => {
      snapshots.push(api.project.getById('p1'))
    })
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual([])
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(sessionRows()).toEqual([
      { id: 'sql-bot', projectId: null },
      { id: 'sql-p1', projectId: null },
      { id: 'sql-p2', projectId: 'p2' }
    ])
    expect(observedSql().filter((sql) => /DELETE\s+FROM\s+sessions/i.test(sql))).toEqual([])
    expect(retry.events).toEqual([{ type: 'project.changed' }])
    expect(await snapshots[0]).toBeNull()
    expect((await api.project.list()).map((project) => project.id)).toEqual(['p2'])
    retry.off()
    off()
  })

  it('NAT-04b 成员清理并落盘后项目事务失败：回滚、项目与 sessions 行原样、无 DELETE FROM sessions、0 事件；重试恰 1 次事件', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
    await seedSessionRow(db, 'sql-p2', 'p2')
    await seedSessionRow(db, 'sql-bot', null)
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('m1', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
          makeSession('bot', {
            settings: {
              bot: 'helper',
              workProject: 'p1',
              workingDirectory: '/work/p1'
            }
          })
        ],
        unreadSessionIds: ['m1', 'bot'],
        aclEntries: [makeAclEntry('m1', 1), makeAclEntry('bot', 2)]
      })
    )
    for (const id of ['m1', 'bot']) {
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('project delete transaction failed')
    let failDelete = true
    mocks.rpc.run.mockImplementation(async (options: { sql: string; values: unknown[] }) => {
      if (failDelete && options.sql.startsWith('DELETE FROM projects')) {
        failDelete = false
        throw failure
      }
      return await harness.run(options as never)
    })
    mocks.rpc.exec.mockClear()

    await expect(api.project.delete({ id: 'p1' })).rejects.toBe(failure)

    const execSql = mocks.rpc.exec.mock.calls.map(([options]) => options.sql)
    expect(execSql).toContain('BEGIN IMMEDIATE')
    expect(execSql).toContain('ROLLBACK')
    expect(events).toEqual([])
    expect((await api.project.list()).map((project) => project.id).sort()).toEqual(['p1', 'p2'])
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    expect(sessionRows()).toEqual([
      { id: 'sql-bot', projectId: null },
      { id: 'sql-p2', projectId: 'p2' }
    ])
    expect(observedSql().filter((sql) => /DELETE\s+FROM\s+sessions/i.test(sql))).toEqual([])
    // 成员生命周期清理已完成且元数据落盘；重试只删项目，不再调用成员删除
    expect(mocks.sessionDeletes).toEqual(['m1'])
    expect(existsSync(harness.file('sessions/m1.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/bot.sqlite'))).toBe(true)
    const failedState = readStateFile(mocks.files)
    expect((failedState.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'bot'
    ])

    mocks.sessionDeletes.length = 0
    mocks.rpc.exec.mockClear()
    mocks.rpc.run.mockClear()
    mocks.rpc.query.mockClear()
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual([])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.list()).map((project) => project.id)).toEqual(['p2'])
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(sessionRows()).toEqual([
      { id: 'sql-bot', projectId: null },
      { id: 'sql-p2', projectId: 'p2' }
    ])
    expect(observedSql().filter((sql) => /DELETE\s+FROM\s+sessions/i.test(sql))).toEqual([])
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual(['bot'])
    off()
  })
})

it('DEL-03b 跨项目父子/非成员保护：p1 根的 p2 child 不被级联，p2 成员、ACL 与 SQL 行完全保留', async () => {
  const db = await openAppDatabase()
  await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
  await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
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
    await harness.writeNativeFile(`sessions/${id}.sqlite`)
  }
  const api = await createApi()
  const { events, off } = subscribeProjectChanges(api)
  await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
  expect(mocks.sessionDeletes).toEqual(['C1', 'R1'])
  expect(existsSync(harness.file('sessions/R1.sqlite'))).toBe(false)
  expect(existsSync(harness.file('sessions/C1.sqlite'))).toBe(false)
  expect(existsSync(harness.file('sessions/X2.sqlite'))).toBe(true)
  expect(existsSync(harness.file('sessions/M2.sqlite'))).toBe(true)
  const state = readStateFile(mocks.files)
  expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
    'X2',
    'M2'
  ])
  expect(state.unreadSessionIds).toEqual(['X2', 'M2'])
  expect(
    (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
  ).toEqual(['X2', 'M2'])
  expect(projectRows().map((row) => row.id)).toEqual(['p2'])
  expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
  off()
})

describe('iOS project · native 路径与 bot 快照', () => {
  it('NAT-06 路径更新写 state 并更新 bot/子会话两处目录，成员实时解析；改名不写 state；无漂移同 path 是 no-op', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p-a', name: 'Alpha', path: '/old/root' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'Other', path: '/other' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('member', {
            projectId: 'p-a',
            settings: { workingDirectory: '/old/root' }
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p-a', workingDirectory: '/old/root' }
          }),
          makeSession('bot-child', {
            parentId: 'bot',
            settings: { bot: 'helper', workProject: 'p-a', workingDirectory: '/old/root' }
          }),
          makeSession('other-bot', {
            settings: { bot: 'other', workProject: 'p2', workingDirectory: '/other' }
          }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })
        ]
      })
    )
    const api = await createApi()
    const events: Array<{ type: string }> = []
    const callbackStates: string[] = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      events.push(event)
      callbackStates.push(mocks.files.get(STATE_FILE) ?? '')
    })
    mocks.write.mockClear()

    await expect(api.project.update({ id: 'p-a', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(projectRows().find((row) => row.id === 'p-a')?.path).toBe('/new/root')
    expect(mocks.write.mock.calls.filter(([path]) => path === STATE_FILE)).toHaveLength(1)
    expect(callbackStates).toHaveLength(1)
    const during = JSON.parse(callbackStates[0]!) as {
      sessions: Array<{ id: string; settings: { workingDirectory?: string } }>
    }
    expect(during.sessions.find((session) => session.id === 'bot')?.settings.workingDirectory).toBe(
      '/new/root'
    )
    expect(
      during.sessions.find((session) => session.id === 'bot-child')?.settings.workingDirectory
    ).toBe('/new/root')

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
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/new/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/new/root')
      expect(info?.settings.workingDirectory, id).toBe('/new/root')
    }

    mocks.write.mockClear()
    await expect(api.project.update({ id: 'p-a', name: 'Renamed' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(2)
    expect(mocks.write.mock.calls.filter(([path]) => path === STATE_FILE)).toHaveLength(0)

    const beforeSamePath = (await api.project.getById('p-a'))!
    const rowBeforeSamePath = projectRows().find((row) => row.id === 'p-a')
    mocks.write.mockClear()
    await expect(api.project.update({ id: 'p-a', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toHaveLength(2)
    expect(mocks.write).not.toHaveBeenCalled()
    expect((await api.project.getById('p-a'))?.updatedAt).toBe(beforeSamePath.updatedAt)
    expect(projectRows().find((row) => row.id === 'p-a')?.updatedAt).toBe(
      rowBeforeSamePath?.updatedAt
    )
    off()
  })
})

describe('iOS project · native 路径失败与快照回滚', () => {
  function seedPathFixture(): Promise<void> {
    return (async () => {
      const db = await openAppDatabase()
      await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/old/root' }))
      await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/other' }))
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
    })()
  }

  function botDirs(): Map<string, string | undefined> {
    const state = readStateFile(mocks.files)
    return new Map(
      (state.sessions as Array<{ id: string; settings: { workingDirectory?: string } }>).map(
        (session) => [session.id, session.settings.workingDirectory]
      )
    )
  }

  it('NAT-07 ios-state.json 写失败：项目路径与 bot 快照都保持旧值、0 事件；重试成功后删除回退新路径', async () => {
    await seedPathFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('ios-state write failed')
    let failOnce = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failOnce) {
        failOnce = false
        throw failure
      }
      mocks.files.set(path, text)
    })

    await expect(api.project.update({ id: 'p1', path: '/new/root' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect(projectRows().find((row) => row.id === 'p1')?.path).toBe('/old/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
    }
    expect(botDirs().get('bot')).toBe('/old/root')
    expect(botDirs().get('bot-child')).toBe('/old/root')

    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    await expect(api.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    expect(projectRows().find((row) => row.id === 'p1')?.path).toBe('/new/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/new/root')
      expect(info?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')

    await api.project.delete({ id: 'p1' })
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('bot-child'))?.workingDirectory).toBe('/new/root')
    off()
  })

  it('NAT-07b 项目 SQL 更新本身失败：项目与 bot 快照保持旧值、0 事件；重试收敛到新路径', async () => {
    await seedPathFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const failure = new Error('project update failed')
    let failOnce = true
    mocks.rpc.run.mockImplementation(async (options: { sql: string; values: unknown[] }) => {
      if (failOnce && options.sql.startsWith('UPDATE projects')) {
        failOnce = false
        throw failure
      }
      return await harness.run(options as never)
    })

    await expect(api.project.update({ id: 'p1', path: '/new/root' })).rejects.toBe(failure)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect(projectRows().find((row) => row.id === 'p1')?.path).toBe('/old/root')
    const botFailed = await api.session.getById('bot')
    expect(botFailed?.workingDirectory).toBe('/old/root')
    expect(botFailed?.settings.workingDirectory).toBe('/old/root')
    expect(botDirs().get('bot')).toBe('/old/root')

    await expect(api.project.update({ id: 'p1', path: '/new/root' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('bot'))?.settings.workingDirectory).toBe('/new/root')
    off()
  })
})

describe('iOS project · 重建恢复（native）', () => {
  it('RLD-02 reset 重建恢复活动/归档/settings/bot 快照，已删不复活、旧 projects 不回流、新订阅收到事件', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(
      db,
      makeProject({
        id: 'p-a',
        name: 'Alpha',
        path: '/work/alpha',
        systemPrompt: 'alpha prompt',
        settings: { enabledTools: ['bash'], knowledgeBases: [] },
        createdAt: 100,
        updatedAt: 100
      })
    )
    await seedProjectRow(
      db,
      makeProject({
        id: 'p-arch',
        name: 'Archived',
        path: '/work/arch',
        archivedAt: 500,
        createdAt: 90,
        updatedAt: 90
      })
    )
    await seedProjectRow(
      db,
      makeProject({
        id: 'p-del',
        name: 'Delete',
        path: '/work/del',
        createdAt: 80,
        updatedAt: 80
      })
    )
    const legacy = makeProject({ id: 'legacy', name: 'Legacy', path: '/legacy' })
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
    expect(readStateFile(mocks.files)).not.toHaveProperty('projects')

    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
    expect(mocks.rpc.reset).toHaveBeenCalledTimes(1)

    vi.resetModules()
    const secondApi = await createApi()

    expect(mocks.rpc.open.mock.calls.map(([options]) => options.path)).toEqual([
      'shuvix.db',
      'shuvix.db'
    ])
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
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['p-a', 'p-arch', created.id].sort())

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

describe('iOS project · native 删除元数据落盘失败（IDEL）', () => {
  async function seedNativeIdelFixture(): Promise<void> {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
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
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
  }

  it('IDEL-01 ios-state.json 写失败：拒绝删除并恢复内存、0 事件、磁盘与 SQL 项目不变；重载一致；重试再次清理成员并恰 1 次事件', async () => {
    await seedNativeIdelFixture()
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const stateBefore = mocks.files.get(STATE_FILE)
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
    expect((await api.project.list()).map((project) => project.id).sort()).toEqual(['p1', 'p2'])
    expect((await api.session.getById('root'))?.id).toBe('root')
    expect((await api.session.getById('child'))?.id).toBe('child')
    expect((await api.session.getById('bot'))?.id).toBe('bot')
    expect(Object.keys(await api.session.unread())).toEqual(
      expect.arrayContaining(['root', 'child', 'bot', 'p2-member'])
    )
    expect((await api.session.listAcl('root')).some((entry) => entry.source === 'user')).toBe(true)
    expect((await api.session.listAcl('child')).some((entry) => entry.source === 'user')).toBe(true)
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    expect(observedSql().filter((sql) => /DELETE\s+FROM\s+sessions/i.test(sql))).toEqual([])
    off()

    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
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
    expect(existsSync(harness.file('sessions/root.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/child.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/p2-member.sqlite'))).toBe(true)
    expect(existsSync(harness.file('sessions/bot.sqlite'))).toBe(true)
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member',
      'bot'
    ])
    expect(state.unreadSessionIds).toEqual(['p2-member', 'bot'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['p2-member', 'bot'])
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(retry.events).toEqual([{ type: 'project.changed' }])
    expect(await snapshots[0]).toBeNull()
    retry.off()
  })

  it('IDEL-02 多根：第 2 根落盘失败时第 1 根已消失、第 2 根与项目保留；重载一致；重试清第 2 根并删项目', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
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
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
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
    const disk = readStateFile(mocks.files)
    expect((disk.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'root2',
      'p2-member'
    ])
    expect(disk.unreadSessionIds).toEqual(['root2', 'p2-member'])
    expect(await api.session.getById('root1')).toBeNull()
    expect((await api.session.getById('root2'))?.id).toBe('root2')
    expect((await api.project.getById('p1'))?.id).toBe('p1')
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    off()

    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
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
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    retry.off()
  })
})

describe('iOS project · 成员准入与删除全窗口（native）', () => {
  it('ADM-IOS-NAT-01 真实转写删除挂起在 root 时移出/移入失败、转写仍在、0 事件；释放后清理完成恰 1 次事件', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
    await seedSessionRow(db, 'sql-p2', 'p2')
    await seedSessionRow(db, 'sql-bot', null)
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
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const started = deferred<void>()
    const gate = deferred<void>()
    const attempted: string[] = []
    let gated = false
    mocks.rpc.delete.mockImplementation(async (options: { path: string }) => {
      attempted.push(options.path)
      if (options.path === 'sessions/root.sqlite' && !gated) {
        gated = true
        started.resolve()
        await gate.promise
      }
      return await harness.delete(options as never)
    })

    const deleting = api.project.delete({ id: 'p1' })
    await started.promise
    expect(await isSettled(deleting)).toBe(false)
    expect(attempted).toEqual(['sessions/child.sqlite', 'sessions/root.sqlite'])
    expect(events).toEqual([])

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
    expect(existsSync(harness.file('sessions/root.sqlite'))).toBe(true)
    expect(existsSync(harness.file('sessions/child.sqlite'))).toBe(false)
    const stateDuring = readStateFile(mocks.files)
    expect((stateDuring.sessions as Array<{ id: string }>).map((session) => session.id)).toContain(
      'root'
    )
    expect(events).toEqual([])

    gate.resolve(undefined)
    await expect(deleting).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    expect(existsSync(harness.file('sessions/root.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/child.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/p2-member.sqlite'))).toBe(true)
    expect(existsSync(harness.file('sessions/bot.sqlite'))).toBe(true)
    const state = readStateFile(mocks.files)
    expect((state.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member',
      'bot'
    ])
    expect(state.unreadSessionIds).toEqual(['p2-member', 'bot'])
    expect(
      (state.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['p2-member', 'bot'])
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(sessionRows()).toEqual([
      { id: 'sql-bot', projectId: null },
      { id: 'sql-p2', projectId: 'p2' }
    ])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    off()
  })

  it('ADM-IOS-NAT-02 最终边界：成员在 ios-state 而 SQL sessions 为空也不能误判安全；删项目行前迟到新建/移入被拒', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
    await seedSessionRow(db, 'sql-p2', 'p2')
    await seedSessionRow(db, 'sql-bot', null)
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('m1', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/work/p1' }
          })
        ],
        unreadSessionIds: ['m1', 'p2-member', 'bot'],
        aclEntries: [makeAclEntry('m1', 1), makeAclEntry('p2-member', 2), makeAclEntry('bot', 3)]
      })
    )
    for (const id of ['m1', 'p2-member', 'bot']) {
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
    // SQL sessions 表没有任何 projectId='p1' 行：安全判定不能靠 SQL 空表放行
    expect(sessionRows().some((row) => row.projectId === 'p1')).toBe(false)
    const api = await createApi()
    const { events, off } = subscribeProjectChanges(api)
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.rpc.run.mockImplementation(async (options: { sql: string }) => {
      if (!gated && options.sql.startsWith('DELETE FROM projects')) {
        gated = true
        started.resolve()
        await gate.promise
      }
      return await harness.run(options as never)
    })
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')

    const deleting = api.project.delete({ id: 'p1' })
    await started.promise
    // 宿主生命周期已清理 m1 并落盘，停在删项目行前
    expect(mocks.sessionDeletes).toEqual(['m1'])
    expect(existsSync(harness.file('sessions/m1.sqlite'))).toBe(false)
    const stateDuring = readStateFile(mocks.files)
    expect((stateDuring.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([
      'p2-member',
      'bot'
    ])
    expect(stateDuring.unreadSessionIds).toEqual(['p2-member', 'bot'])
    expect(
      (stateDuring.aclEntries as Array<{ sessionId: string }>).map((entry) => entry.sessionId)
    ).toEqual(['p2-member', 'bot'])
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['p1', 'p2'])
    expect(events).toEqual([])
    expect(await isSettled(deleting)).toBe(false)

    await expect(api.session.create({ projectId: 'p1' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    await expect(api.session.updateProject({ id: 'p2-member', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    expect((await api.session.getById('p2-member'))?.projectId).toBe('p2')
    const duringSessions = await api.session.list()
    expect(
      duringSessions.filter(
        (session) => (session as { projectId?: string | null }).projectId === 'p1'
      )
    ).toEqual([])
    expect(events).toEqual([])

    gate.resolve(undefined)
    await expect(deleting).resolves.toEqual({ success: true })
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(observedSql().filter((sql) => /DELETE\s+FROM\s+sessions/i.test(sql))).toEqual([])
    off()

    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
    vi.resetModules()
    const reloaded = await createApi()
    const sessions = await reloaded.session.list()
    expect(
      sessions.filter((session) => (session as { projectId?: string | null }).projectId === 'p1')
    ).toEqual([])
    expect((await reloaded.project.list()).map((project) => project.id)).toEqual(['p2'])
  })

  it('ADM-IOS-03 删除后陈旧 id：新建/移入失败；无项目与新项目写成功；无任何 session 指向 p1', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
    await seedSessionRow(db, 'sql-p2', 'p2')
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
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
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
      (await api.session.listAcl('p2-member')).some(
        (entry) => entry.target === '/granted/after' && entry.source === 'user'
      )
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
})

describe('iOS project · 目标存在性与重开（native final closure）', () => {
  async function reopenNativeHost(): Promise<ShuviXAPI> {
    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
    vi.resetModules()
    return await createApi()
  }

  it('ADM-IOS-NAT-03 native 重新打开（关库/重置连接/新 host）：旧 id 新建/移入失败、无 p1 残留；无关写成功', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { projectId: 'p1', settings: { workingDirectory: '/work/p1' } }),
          makeSession('p2-member', {
            projectId: 'p2',
            settings: { workingDirectory: '/work/p2' }
          }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })
        ]
      })
    )
    for (const id of ['root', 'p2-member']) {
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
    const api = await createApi()
    await expect(api.project.delete({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(await api.project.getById('p1')).toBeNull()

    const reloaded = await reopenNativeHost()
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')
    expect(await reloaded.project.getById('p1')).toBeNull()
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(stateSessionProjectIdCount(mocks.files.get(STATE_FILE), 'p1')).toBe(0)
    await expect(reloaded.session.create({ projectId: 'p1' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    await expect(
      reloaded.session.updateProject({ id: 'p2-member', projectId: 'p1' })
    ).resolves.toEqual({ success: false })
    expect((await reloaded.session.getById('p2-member'))?.projectId).toBe('p2')
    expect(stateSessionProjectIdCount(mocks.files.get(STATE_FILE), 'p1')).toBe(0)

    await expect(reloaded.session.create({ title: 'nat-no-project' })).resolves.toMatchObject({
      title: 'nat-no-project',
      projectId: null
    })
    await expect(
      reloaded.session.create({ title: 'nat-p2', projectId: 'p2' })
    ).resolves.toMatchObject({ title: 'nat-p2', projectId: 'p2' })
    await expect(
      reloaded.session.updateTitle({ id: 'p2-member', title: 'NAT P2 renamed' })
    ).resolves.toEqual({ success: true })
    await expect(reloaded.session.markUnread('p2-member')).resolves.toEqual({ success: true })
    await expect(
      reloaded.session.grantAcl({ id: 'p2-member', target: '/granted/nat', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      reloaded.session.updateEnabledTools({ id: 'p2-member', enabledTools: [] })
    ).resolves.toEqual({ success: true })
    expect((await reloaded.session.getById('p2-member'))?.title).toBe('NAT P2 renamed')
    expect(
      stateSessions(mocks.files.get(STATE_FILE)).filter((session) => session.projectId === 'p1')
    ).toEqual([])
  })

  it('ADM-IOS-NAT-04 legacy 孤儿迁出成功；目标不存在/删除中失败；delete 挂起期间来源 p1 迁出失败', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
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
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
    const api = await createApi()
    await expect(
      api.session.updateProject({ id: 'orphan-null', projectId: null })
    ).resolves.toEqual({ success: true })
    expect(stateSessionProjectId(mocks.files.get(STATE_FILE), 'orphan-null')).toBeNull()
    await expect(api.session.updateProject({ id: 'orphan-p2', projectId: 'p2' })).resolves.toEqual({
      success: true
    })
    expect(stateSessionProjectId(mocks.files.get(STATE_FILE), 'orphan-p2')).toBe('p2')
    await expect(
      api.session.updateProject({ id: 'p2-member', projectId: 'missing-project' })
    ).resolves.toEqual({ success: false })
    expect((await api.session.getById('p2-member'))?.projectId).toBe('p2')

    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.rpc.delete.mockImplementation(async (options: { path: string }) => {
      if (options.path === 'sessions/root.sqlite' && !gated) {
        gated = true
        started.resolve()
        await gate.promise
      }
      return await harness.delete(options as never)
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
    gate.resolve()
    await expect(deleting).resolves.toEqual({ success: true })
    expect(projectRows().map((row) => row.id)).toEqual(['p2'])
    expect(stateSessionProjectIdCount(mocks.files.get(STATE_FILE), 'p1')).toBe(0)
  })

  it('ADM-IOS-NAT-05 公开 hidden 创建/移入拒绝；内部 openNote 无 carrier 行创建并复用同一会话', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })]
      })
    )
    const api = await createApi()
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')
    await expect(api.session.create({ projectId: KNOWLEDGE_PROJECT_ID })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    const beforeCount = stateSessions(mocks.files.get(STATE_FILE)).length
    // 空 / 纯空白 projectId 不得落盘
    for (const bad of ['', '   ']) {
      await expect(
        api.session.create({ projectId: bad, title: 'EMPTY-PROJECT-ID' }),
        JSON.stringify(bad)
      ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    }
    expect(
      stateSessions(mocks.files.get(STATE_FILE)).some(
        (session) => session.title === 'EMPTY-PROJECT-ID'
      )
    ).toBe(false)
    expect(stateSessions(mocks.files.get(STATE_FILE)).length).toBe(beforeCount)
    for (const target of [
      KNOWLEDGE_BUILTIN_PROJECT_ID,
      '__bots',
      '__knowledge__fake',
      '__KNOWLEDGE__',
      '__daily'
    ]) {
      await expect(
        api.session.updateProject({ id: 'temp', projectId: target }),
        target
      ).resolves.toEqual({ success: false })
    }
    expect((await api.session.getById('temp'))?.projectId).toBeNull()
    expect(stateSessions(mocks.files.get(STATE_FILE)).length).toBe(beforeCount)

    const first = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    const second = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    expect(second.id).toBe(first.id)
    const notes = stateSessions(mocks.files.get(STATE_FILE)).filter(
      (session) => session.settings?.notebookPath === 'ios-builtin://knowledge/guide.md'
    )
    expect(notes).toHaveLength(1)
    expect(notes[0]!.id).toBe(first.id)
  })

  it('OLD-IOS-NOTE-02 native 旧内建笔记重开后复用原会话、无重复/无失败', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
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
    expect((await api.knowledge.openNote({ path: 'old-guide.md' })).id).toBe('old-null')
    expect((await api.knowledge.openNote({ path: 'hidden-guide.md' })).id).toBe('old-hidden')
    const notesBefore = stateSessions(mocks.files.get(STATE_FILE)).filter((session) =>
      String(session.settings?.notebookPath ?? '').startsWith('ios-builtin://knowledge/')
    )
    expect(notesBefore.map((session) => session.id).sort()).toEqual(['old-hidden', 'old-null'])

    const reloaded = await reopenNativeHost()
    expect((await reloaded.knowledge.openNote({ path: 'old-guide.md' })).id).toBe('old-null')
    expect((await reloaded.knowledge.openNote({ path: 'hidden-guide.md' })).id).toBe('old-hidden')
    const notesAfter = stateSessions(mocks.files.get(STATE_FILE)).filter((session) =>
      String(session.settings?.notebookPath ?? '').startsWith('ios-builtin://knowledge/')
    )
    expect(notesAfter.map((session) => session.id).sort()).toEqual(['old-hidden', 'old-null'])
  })
})

describe('iOS project · 归属写落盘确认（B-ios native）', () => {
  function configChangedFor(events: AppEvent[], sessionId: string): AppEvent[] {
    return events.filter(
      (event) =>
        event.type === 'session.configChanged' &&
        (event as unknown as { sessionId?: string }).sessionId === sessionId
    )
  }

  async function reopenNativeHost(): Promise<ShuviXAPI> {
    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
    vi.resetModules()
    return await createApi()
  }

  it('B-NAT-01 归属写失败/重试、等待中 delete 联动、无关写保留、reload 一致', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'P', name: 'P', path: '/work/P' }))
    await seedProjectRow(db, makeProject({ id: 'Q', name: 'Q', path: '/work/Q' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('S', {
            projectId: 'P',
            title: 'S',
            settings: { workingDirectory: '/work/P' }
          }),
          makeSession('T', {
            projectId: 'P',
            title: 'T',
            settings: { workingDirectory: '/work/P' }
          }),
          makeSession('U', {
            projectId: 'Q',
            title: 'U',
            settings: { workingDirectory: '/work/Q' }
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'P', workingDirectory: '/work/P' }
          })
        ],
        unreadSessionIds: ['S', 'T', 'U', 'bot'],
        aclEntries: [
          makeAclEntry('S', 1),
          makeAclEntry('T', 2),
          makeAclEntry('U', 3),
          makeAclEntry('bot', 4)
        ]
      })
    )
    for (const id of ['S', 'T', 'U', 'bot']) {
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
    }
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    // ① T -> Q 首次写失败：false、仍在 P、无 configChanged；重试成功恰一次 configChanged
    let failT = true
    let tFailures = 0
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failT && stateSession(text, 'T')?.projectId === 'Q') {
        failT = false
        tFailures += 1
        throw new Error('T state write failed')
      }
      mocks.files.set(path, text)
    })
    await expect(api.session.updateProject({ id: 'T', projectId: 'Q' })).resolves.toEqual({
      success: false
    })
    expect(tFailures).toBe(1)
    expect((await api.session.getById('T'))?.projectId).toBe('P')
    expect(stateSessionProjectId(mocks.files.get(STATE_FILE), 'T')).toBe('P')
    expect(configChangedFor(events, 'T')).toEqual([])
    expect(projectEvents(events)).toEqual([])

    await expect(api.session.updateProject({ id: 'T', projectId: 'Q' })).resolves.toEqual({
      success: true
    })
    expect((await api.session.getById('T'))?.projectId).toBe('Q')
    expect(stateSessionProjectId(mocks.files.get(STATE_FILE), 'T')).toBe('Q')
    expect(configChangedFor(events, 'T')).toHaveLength(1)
    expect(projectEvents(events)).toEqual([])

    // ② S -> Q 门闩挂起后失败；等待中 delete(P) 不 settle；无关写保留；释放后 delete 清理 S、1 次 project.changed
    const writeStarted = deferred<void>()
    const releaseWrite = deferred<void>()
    let gated = false
    let sFailures = 0
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && !gated && stateSession(text, 'S')?.projectId === 'Q') {
        gated = true
        writeStarted.resolve()
        await releaseWrite.promise
        sFailures += 1
        throw new Error('S state write failed')
      }
      mocks.files.set(path, text)
    })
    const updatingS = api.session.updateProject({ id: 'S', projectId: 'Q' })
    await writeStarted.promise
    const deletingP = api.project.delete({ id: 'P' })
    await vi.waitFor(async () => {
      expect(await isSettled(deletingP)).toBe(false)
    })
    expect(mocks.sessionDeletes).toEqual([])
    const renameU = api.session.updateTitle({ id: 'U', title: 'U renamed' })
    const readU = api.session.markRead('U')
    const aclU = api.session.grantAcl({ id: 'U', target: '/granted/u2', access: 'read' })
    const newNoProject = api.session.create({ title: 'NAT-NEW' })
    await vi.waitFor(async () => {
      expect((await api.session.getById('U'))?.title).toBe('U renamed')
      expect(Object.keys(await api.session.unread())).not.toContain('U')
      expect((await api.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')).toBe(
        true
      )
      expect((await api.session.list()).some((session) => session.title === 'NAT-NEW')).toBe(true)
    })
    expect(await isSettled(updatingS)).toBe(false)

    releaseWrite.resolve()
    await expect(updatingS).resolves.toEqual({ success: false })
    await expect(deletingP).resolves.toEqual({ success: true })
    await Promise.allSettled([renameU, readU, aclU, newNoProject])
    expect(sFailures).toBe(1)
    expect(mocks.sessionDeletes).toEqual(['S'])
    expect(configChangedFor(events, 'S')).toEqual([])
    expect(projectEvents(events)).toEqual([{ type: 'project.changed' }])
    expect(await api.session.getById('S')).toBeNull()
    expect(await api.project.getById('P')).toBeNull()
    expect((await api.session.getById('T'))?.projectId).toBe('Q')
    expect((await api.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await api.session.unread())).not.toContain('U')
    expect((await api.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')).toBe(
      true
    )
    expect((await api.session.list()).some((session) => session.title === 'NAT-NEW')).toBe(true)
    expect((await api.session.getById('bot'))?.projectId).toBeNull()
    expect((await api.session.getById('bot'))?.settings.workProject).toBe('P')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/work/P')
    expect(existsSync(harness.file('sessions/S.sqlite'))).toBe(false)
    off()

    const reloaded = await reopenNativeHost()
    expect(await reloaded.project.getById('P')).toBeNull()
    expect(await reloaded.session.getById('S')).toBeNull()
    expect((await reloaded.session.getById('T'))?.projectId).toBe('Q')
    expect((await reloaded.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await reloaded.session.unread())).not.toContain('U')
    expect(
      (await reloaded.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')
    ).toBe(true)
    expect((await reloaded.session.list()).some((session) => session.title === 'NAT-NEW')).toBe(
      true
    )
    expect((await reloaded.session.getById('bot'))?.projectId).toBeNull()
    expect((await reloaded.session.getById('bot'))?.workingDirectory).toBe('/work/P')
  })

  it('B-NAT-02 create 非空项目与内建笔记 reuse 归属写失败：明确失败、清理未确认成员、无孤儿/无 configChanged', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'P', name: 'P', path: '/work/P' }))
    writeStateFile(mocks.files, makeState())
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    let failCreate = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failCreate) {
        if (
          stateSessions(text).some(
            (session) => session.title === 'NAT-CREATE' && session.projectId === 'P'
          )
        ) {
          failCreate = false
          throw new Error('create state write failed')
        }
      }
      mocks.files.set(path, text)
    })
    await expect(api.session.create({ title: 'NAT-CREATE', projectId: 'P' })).rejects.toThrow(
      'create state write failed'
    )
    expect((await api.session.list()).some((session) => session.title === 'NAT-CREATE')).toBe(false)
    expect(
      stateSessions(mocks.files.get(STATE_FILE)).some((session) => session.title === 'NAT-CREATE')
    ).toBe(false)
    await expect(
      api.session.create({ title: 'NAT-CREATE', projectId: 'P' })
    ).resolves.toMatchObject({ title: 'NAT-CREATE', projectId: 'P' })

    const note = await api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })
    await expect(api.session.updateProject({ id: note.id, projectId: null })).resolves.toEqual({
      success: true
    })
    events.length = 0
    let failReuse = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failReuse) {
        if (stateSession(text, note.id)?.projectId === KNOWLEDGE_BUILTIN_PROJECT_ID) {
          failReuse = false
          throw new Error('note reuse write failed')
        }
      }
      mocks.files.set(path, text)
    })
    await expect(api.knowledge.openNote({ path: 'guide.md', title: 'Guide' })).rejects.toThrow(
      'note reuse write failed'
    )
    expect((await api.session.getById(note.id))?.projectId).toBeNull()
    expect(stateSessionProjectId(mocks.files.get(STATE_FILE), note.id)).toBeNull()
    expect(
      stateSessions(mocks.files.get(STATE_FILE)).filter(
        (session) => session.settings?.notebookPath === 'ios-builtin://knowledge/guide.md'
      )
    ).toHaveLength(1)
    expect(configChangedFor(events, note.id)).toEqual([])
    off()
  })
})

describe('iOS project · 路径挂起与复合失败（C1/C2 native）', () => {
  it('IOS-PATH-PEND-02 失败分支：挂起期间两处目录都旧（含 bot 无键边界）；失败后仍旧、0 事件', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/old/root' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/other' }))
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
          makeSession('bot-nokey', {
            settings: { bot: 'helper', workProject: 'p1' }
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
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const nokeyBefore = await api.session.getById('bot-nokey')
    expect(nokeyBefore?.settings).not.toHaveProperty('workingDirectory')
    const nokeyOldResolved = nokeyBefore!.workingDirectory
    const failure = new Error('state bot write failed')
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && !gated) {
        if (stateSession(text, 'bot')?.settings?.workingDirectory === '/new/root') {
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
    expect(harness.readRows('shuvix.db', "SELECT path FROM projects WHERE id = 'p1'")).toEqual([
      { path: '/new/root' }
    ])
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
    }
    const nokeyDuring = await api.session.getById('bot-nokey')
    expect(nokeyDuring?.workingDirectory).toBe(nokeyOldResolved)
    expect(nokeyDuring?.settings).not.toHaveProperty('workingDirectory')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/old/root')
    expect((await api.session.getById('other-bot'))?.workingDirectory).toBe('/other')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot')).toBe('/old/root')
    expect(events).toEqual([])

    gate.resolve()
    await expect(updating).rejects.toBe(failure)
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect(harness.readRows('shuvix.db', "SELECT path FROM projects WHERE id = 'p1'")).toEqual([
      { path: '/old/root' }
    ])
    for (const id of ['bot', 'bot-child']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe('/old/root')
      expect(info?.settings.workingDirectory, id).toBe('/old/root')
    }
    const nokeyAfter = await api.session.getById('bot-nokey')
    expect(nokeyAfter?.workingDirectory).toBe(nokeyOldResolved)
    expect(nokeyAfter?.settings).not.toHaveProperty('workingDirectory')
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot')).toBe('/old/root')
    expect(events).toEqual([])
    off()
  })

  it('IOS-PATH-PEND-02 成功分支：挂起期间两处都旧；成功后两处都新（含 bot 无键变为新键）且恰 1 次 project.changed', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/old/root' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('member', {
            projectId: 'p1',
            settings: { workingDirectory: '/old/root' }
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/bot' }
          }),
          makeSession('bot-nokey', { settings: { bot: 'helper', workProject: 'p1' } }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })
        ]
      })
    )
    const api = await createApi()
    const projectEventsList: AppEvent[] = []
    const callbackStates: string[] = []
    const off = api.events.subscribe((event) => {
      if (event.type !== 'project.changed') return
      projectEventsList.push(event)
      callbackStates.push(mocks.files.get(STATE_FILE) ?? '')
    })
    const nokeyBefore = await api.session.getById('bot-nokey')
    expect(nokeyBefore?.settings).not.toHaveProperty('workingDirectory')
    const nokeyOldResolved = nokeyBefore!.workingDirectory
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && !gated) {
        if (stateSession(text, 'bot')?.settings?.workingDirectory === '/new/root') {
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
    expect(harness.readRows('shuvix.db', "SELECT path FROM projects WHERE id = 'p1'")).toEqual([
      { path: '/new/root' }
    ])
    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    for (const id of ['bot', 'bot-nokey']) {
      const info = await api.session.getById(id)
      expect(info?.workingDirectory, id).toBe(id === 'bot' ? '/old/bot' : nokeyOldResolved)
      if (id === 'bot') expect(info?.settings.workingDirectory).toBe('/old/bot')
      else expect(info?.settings).not.toHaveProperty('workingDirectory')
    }
    expect(projectEventsList).toEqual([])

    gate.resolve()
    await expect(updating).resolves.toEqual({ success: true })
    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    const botAfter = await api.session.getById('bot')
    expect(botAfter?.workingDirectory).toBe('/new/root')
    expect(botAfter?.settings.workingDirectory).toBe('/new/root')
    const nokeyAfter = await api.session.getById('bot-nokey')
    expect(nokeyAfter?.workingDirectory).toBe('/new/root')
    expect(nokeyAfter?.settings.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot')).toBe('/new/root')
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot-nokey')).toBe('/new/root')
    expect(projectEvents(projectEventsList)).toEqual([{ type: 'project.changed' }])
    expect(callbackStates).toHaveLength(1)
    expect(stateSessionWorkingDirectory(callbackStates[0], 'bot')).toBe('/new/root')
    off()
  })

  it('SNAP-IOS-06N 复合失败（SQL 补偿失败 + state 写失败）：ProjectUpdateCommitError、项目新/bot 旧/0 事件；reload 同路径重试同步并恰 1 次事件；再失败仍报错', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'p1', name: 'P1', path: '/old' }))
    await seedProjectRow(db, makeProject({ id: 'p2', name: 'P2', path: '/other' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old' }
          }),
          makeSession('temp', { settings: { workingDirectory: '/tmp/own' } })
        ]
      })
    )
    const api = await createApi()
    const { ProjectUpdateCommitError } = await import('@shuvix/app-storage')
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const runImpl = mocks.rpc.run.getMockImplementation()!
    let failCompensation = true
    mocks.rpc.run.mockImplementation(async (options: { sql: string; values: unknown[] }) => {
      if (
        failCompensation &&
        options.sql.startsWith('UPDATE projects') &&
        options.values.includes('/old')
      ) {
        failCompensation = false
        throw new Error('projects compensation failed')
      }
      return await runImpl(options as never)
    })
    let failState = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failState) {
        if (stateSession(text, 'bot')?.settings?.workingDirectory === '/new') {
          failState = false
          throw new Error('state snapshot write failed')
        }
      }
      mocks.files.set(path, text)
    })
    const err: unknown = await api.project
      .update({ id: 'p1', path: '/new' })
      .catch((error) => error)
    expect(err).toBeInstanceOf(ProjectUpdateCommitError)
    expect((err as { projectId?: string }).projectId).toBe('p1')
    expect((err as { committedPath?: string }).committedPath).toBe('/new')
    expect(harness.readRows('shuvix.db', "SELECT path FROM projects WHERE id = 'p1'")).toEqual([
      { path: '/new' }
    ])
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot')).toBe('/old')
    const botAfterFailure = await api.session.getById('bot')
    expect(botAfterFailure?.workingDirectory).toBe('/old')
    expect(botAfterFailure?.settings.workingDirectory).toBe('/old')
    expect(projectEvents(events)).toEqual([])
    off()

    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
    vi.resetModules()
    const reloaded = await createApi()
    expect((await reloaded.project.getById('p1'))?.path).toBe('/new')
    const reloadedBot = await reloaded.session.getById('bot')
    expect(reloadedBot?.workingDirectory).toBe('/old')
    expect(reloadedBot?.settings.workingDirectory).toBe('/old')
    const reloadedEvents: AppEvent[] = []
    const offReloaded = reloaded.events.subscribe((event) => reloadedEvents.push(event))

    // 再失败仍明确报 ProjectUpdateCommitError、0 事件、bot 仍旧
    let failStateAgain = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && failStateAgain) {
        if (stateSession(text, 'bot')?.settings?.workingDirectory === '/new') {
          failStateAgain = false
          throw new Error('state snapshot still failing')
        }
      }
      mocks.files.set(path, text)
    })
    const stillFailing: unknown = await reloaded.project
      .update({ id: 'p1', path: '/new' })
      .catch((error) => error)
    expect(stillFailing).toMatchObject({ name: 'ProjectUpdateCommitError' })
    expect(String((stillFailing as Error).message)).toContain('/new')
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot')).toBe('/old')
    expect(projectEvents(reloadedEvents)).toEqual([])

    mocks.write.mockImplementation(async (path: string, text: string) => {
      mocks.files.set(path, text)
    })
    await expect(reloaded.project.update({ id: 'p1', path: '/new' })).resolves.toEqual({
      success: true
    })
    const repairedBot = await reloaded.session.getById('bot')
    expect(repairedBot?.workingDirectory).toBe('/new')
    expect(repairedBot?.settings.workingDirectory).toBe('/new')
    expect(stateSessionWorkingDirectory(mocks.files.get(STATE_FILE), 'bot')).toBe('/new')
    expect(projectEvents(reloadedEvents)).toEqual([{ type: 'project.changed' }])

    await expect(reloaded.project.update({ id: 'p1', path: '/new' })).resolves.toEqual({
      success: true
    })
    expect(projectEvents(reloadedEvents)).toHaveLength(1)
    offReloaded()
  })
})

describe('iOS project · 并发元数据写事务边界（native final closure）', () => {
  it('并发 project.delete(P) 与 session.delete(B)：先成功的 B 删除落盘不被未确认的 A 删除夹带；A 失败回滚保留项目与成员，重试恰 1 次 project.changed', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, makeProject({ id: 'P', name: 'P', path: '/work/P' }))
    await seedProjectRow(db, makeProject({ id: 'Q', name: 'Q', path: '/work/Q' }))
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
      await harness.writeNativeFile(`sessions/${id}.sqlite`)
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
      if (path === STATE_FILE) {
        const hasA = stateSessions(text).some((session) => session.id === 'A')
        if (!hasA && failedWrites === 0) {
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

    bGate.resolve()
    await expect(deletingB).resolves.toEqual({ success: true })
    expect(await api.session.getById('B')).toBeNull()
    expect((await api.session.getById('A'))?.projectId).toBe('P')
    expect(stateSessions(mocks.files.get(STATE_FILE)).map((session) => session.id)).toEqual([
      'A',
      'U'
    ])
    expect(projectEvents(events)).toEqual([])

    await expect(api.session.updateTitle({ id: 'U', title: 'U renamed' })).resolves.toEqual({
      success: true
    })
    await expect(api.session.markRead('U')).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({ id: 'U', target: '/granted/u2', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    expect((await api.session.getById('U'))?.title).toBe('U renamed')

    aGate.resolve()
    await expect(deletingProject).rejects.toBe(failure)
    expect(failedWrites).toBe(1)
    expect((await api.session.getById('A'))?.projectId).toBe('P')
    expect((await api.project.getById('P'))?.id).toBe('P')
    expect(
      projectRows()
        .map((row) => row.id)
        .sort()
    ).toEqual(['P', 'Q'])
    expect(stateSessionProjectId(mocks.files.get(STATE_FILE), 'A')).toBe('P')
    expect(stateSession(mocks.files.get(STATE_FILE), 'B')).toBeUndefined()
    expect((await api.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await api.session.unread())).not.toContain('U')
    expect((await api.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')).toBe(
      true
    )
    expect(projectEvents(events)).toEqual([])
    off()

    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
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
    expect(stateSessions(mocks.files.get(STATE_FILE)).map((session) => session.id)).toEqual([
      'A',
      'U'
    ])

    const retryEvents: AppEvent[] = []
    const offRetry = reloaded.events.subscribe((event) => retryEvents.push(event))
    await expect(reloaded.project.delete({ id: 'P' })).resolves.toEqual({ success: true })
    expect(projectEvents(retryEvents)).toEqual([{ type: 'project.changed' }])
    expect(await reloaded.session.getById('A')).toBeNull()
    expect(await reloaded.project.getById('P')).toBeNull()
    expect(projectRows().map((row) => row.id)).toEqual(['Q'])
    expect((await reloaded.session.getById('U'))?.title).toBe('U renamed')
    expect(Object.keys(await reloaded.session.unread())).not.toContain('U')
    expect(
      (await reloaded.session.listAcl('U')).some((entry) => entry.target === '/granted/u2')
    ).toBe(true)
    expect(stateSessionProjectIdCount(mocks.files.get(STATE_FILE), 'P')).toBe(0)
    expect(stateSessions(mocks.files.get(STATE_FILE)).map((session) => session.id)).toEqual(['U'])
    offRetry()
  })
})
