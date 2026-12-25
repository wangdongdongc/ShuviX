/**
 * iOS 会话工作目录契约（preview + native 真实 SQLite harness）：
 *
 *   - WORKDIR-01 项目成员创建时不写死项目路径快照：workspace 与 ACL workdir 实时跟随项目根；
 *     项目改路径立即生效；updateProject(null) 后回到无项目宿主工作区（以新建无项目会话为 oracle），
 *     reload 后一致。
 *   - WORKDIR-02 项目成员永远现读项目根；bot/workProject 引用、子会话与 fork 保留自动快照并随项目路径同步，
 *     项目删除前落定到已提交路径并回退该快照；宿主显式给非成员的自带路径不被普通项目迁入/迁出清除；
 *     与项目路径批量写确认/回滚交叉，不调用真实路径工具。
 */
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import {
  makeProject,
  makeSession,
  makeState,
  writeProjectsFile,
  writeStateFile
} from './support/iosProjectFixtures'
import { NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  const sessionDeletes: string[] = []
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
    native: true,
    files,
    hosts,
    sessionDeletes,
    driver,
    client,
    sessionDeps: undefined as SessionHostDeps | undefined,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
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
    reset() {
      files.clear()
      hosts.length = 0
      sessionDeletes.length = 0
      this.native = true
      this.sessionDeps = undefined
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
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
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
      mocks.sessionDeps = deps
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

type Mode = 'preview' | 'native'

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

async function openAppDatabase(): Promise<IosSqliteDatabase> {
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  return await openIosAppDatabase()
}

async function closeAppDatabase(): Promise<void> {
  await (await openAppDatabase()).close()
}

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function reloadApi(mode: Mode): Promise<ShuviXAPI> {
  if (mode === 'native') {
    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
  }
  vi.resetModules()
  return await createApi()
}

async function openMode(mode: Mode): Promise<void> {
  mocks.native = mode === 'native'
  if (mode === 'preview') {
    writeProjectsFile(mocks.files, [])
    writeStateFile(mocks.files, makeState({ sessions: [] }))
  }
}

function subscribe(api: ShuviXAPI): { events: AppEvent[]; off: () => void } {
  const events: AppEvent[] = []
  const off = api.events.subscribe((event) => events.push(event))
  return { events, off }
}

async function seedProject(mode: Mode, id: string, path: string): Promise<void> {
  if (mode === 'preview') {
    writeProjectsFile(mocks.files, [makeProject({ id, name: id, path })])
    return
  }
  const db = await openAppDatabase()
  await db.run(
    'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    id,
    path,
    '',
    '{}',
    0,
    1000,
    1000
  )
}

async function seedSessions(mode: Mode, sessions: Array<Record<string, unknown>>): Promise<void> {
  if (mode === 'preview') {
    writeStateFile(mocks.files, makeState({ sessions, unreadSessionIds: [], aclEntries: [] }))
    return
  }
  const db = await openAppDatabase()
  for (const row of sessions) {
    const settings = (row.settings as Record<string, unknown> | undefined) ?? {}
    await db.run(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(row.id),
      typeof row.title === 'string' ? row.title : String(row.id),
      (row.projectId as string | null) ?? null,
      (row.parentId as string | null) ?? null,
      typeof row.storageKind === 'string' ? row.storageKind : 'durable-sqlite-1',
      JSON.stringify({ enabledTools: [], runtimeEnvId: 'ios-alpine', ...settings }),
      Number(row.createdAt ?? 1000),
      Number(row.updatedAt ?? 1000),
      Number(row.lastActiveAt ?? 1000)
    )
  }
}

async function persistedSettings(mode: Mode, id: string): Promise<Record<string, unknown>> {
  if (mode === 'preview') {
    const { readSessionsFile } = await import('./support/iosProjectFixtures')
    const row = readSessionsFile(mocks.files).find((candidate) => candidate.id === id)
    return (row?.settings as Record<string, unknown>) ?? {}
  }
  const all = harness.readRows('shuvix.db', 'SELECT id, settings FROM sessions ORDER BY id')
  const raw = all.find((row) => row.id === id)?.settings
  return typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

function workdirAclTarget(
  entries: Array<{ source?: string; target?: string }>
): string | undefined {
  return entries.find((entry) => entry.source === 'workdir')?.target
}

function sessionWorkingDirectory(session: unknown): string | undefined {
  return (
    (session as { workingDirectory?: string | null } | null | undefined)?.workingDirectory ??
    undefined
  )
}

beforeEach(async () => {
  vi.resetModules()
  mocks.reset()
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of [...mocks.hosts]) {
    await host.closeAll().catch(() => undefined)
  }
  await harness.dispose()
})

describe.each(['preview', 'native'] as const)('iOS session workingDirectory · %s', (mode) => {
  it('WORKDIR-01 项目成员实时读项目根；改路径/迁出 null 回宿主工作区、ACL 同步且 reload 一致', async () => {
    await openMode(mode)
    await seedProject(mode, 'P', '/data/review-project')
    const api = await createApi()
    const oracle = await api.session.create({ title: 'No Project Oracle' })
    const hostWorkspace = sessionWorkingDirectory(oracle)
    expect(typeof hostWorkspace).toBe('string')
    expect(hostWorkspace).not.toBe('/data/review-project')

    const created = await api.session.create({
      projectId: 'P',
      title: 'Review Session'
    })
    expect(sessionWorkingDirectory(created)).toBe('/data/review-project')
    expect(created.settings).not.toHaveProperty('workingDirectory')
    expect(await persistedSettings(mode, created.id)).not.toHaveProperty('workingDirectory')
    expect(await api.agent.init({ sessionId: created.id })).toMatchObject({
      success: true,
      workingDirectory: '/data/review-project'
    })
    expect(workdirAclTarget(await api.session.listAcl(created.id))).toBe('/data/review-project')
    expect(mocks.client.realpath).not.toHaveBeenCalled()

    expect(await api.project.update({ id: 'P', path: '/data/review-project-v2' })).toEqual({
      success: true
    })
    expect((await api.session.getById(created.id))?.workingDirectory).toBe(
      '/data/review-project-v2'
    )
    expect(await api.agent.init({ sessionId: created.id })).toMatchObject({
      workingDirectory: '/data/review-project-v2'
    })
    expect(workdirAclTarget(await api.session.listAcl(created.id))).toBe('/data/review-project-v2')
    expect(await persistedSettings(mode, created.id)).not.toHaveProperty('workingDirectory')

    expect(await api.session.updateProject({ id: created.id, projectId: null })).toEqual({
      success: true
    })
    const detached = await api.session.getById(created.id)
    expect(detached?.projectId).toBeNull()
    const expectedTempDir = `/temp_workspace/${created.id}`
    expect(detached?.workingDirectory).toBe(expectedTempDir)
    expect(detached?.workingDirectory).not.toBe('/data/review-project-v2')
    expect(detached?.workingDirectory).not.toBe(hostWorkspace)
    expect(workdirAclTarget(await api.session.listAcl(created.id))).toBe(expectedTempDir)
    expect(await persistedSettings(mode, created.id)).not.toHaveProperty('workingDirectory')

    const reloaded = await reloadApi(mode)
    const afterReload = await reloaded.session.getById(created.id)
    expect(afterReload?.workingDirectory).toBe(expectedTempDir)
    expect(workdirAclTarget(await reloaded.session.listAcl(created.id))).toBe(expectedTempDir)
    expect((await reloaded.project.getById('P'))?.path).toBe('/data/review-project-v2')
    expect(mocks.client.realpath).not.toHaveBeenCalled()
  })

  it('WORKDIR-02 成员现读项目根；bot/子会话/fork 快照同步；项目删除回退已提交快照；自带目录不被普通迁出清除', async () => {
    await openMode(mode)
    await seedProject(mode, 'p1', '/work/alpha')
    const rows = [
      {
        id: 'member',
        projectId: 'p1',
        settings: {}
      },
      {
        id: 'fork',
        projectId: 'p1',
        settings: { workingDirectory: '/fork/workspace' }
      },
      {
        id: 'bot',
        settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/snapshot' }
      },
      {
        id: 'bot-child',
        parentId: 'bot',
        settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/snapshot' }
      },
      {
        id: 'ref',
        settings: { workProject: 'p1' }
      },
      {
        id: 'temp',
        settings: { workingDirectory: '/own/temp' }
      },
      {
        id: 'carried',
        settings: { workingDirectory: '/own/workspace' }
      }
    ]
    await seedSessions(
      mode,
      rows.map((row, index) =>
        makeSession(row.id, {
          ...row,
          lastActiveAt: 1000 + index
        })
      )
    )
    const api = await createApi()
    const { events, off } = subscribe(api)

    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/alpha')
    expect(workdirAclTarget(await api.session.listAcl('member'))).toBe('/work/alpha')
    expect((await api.session.getById('fork'))?.workingDirectory).toBe('/work/alpha')
    expect((await api.session.getById('fork'))?.settings.workingDirectory).toBe('/fork/workspace')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/old/snapshot')
    expect((await api.session.getById('ref'))?.workingDirectory).not.toBe('/work/alpha')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/own/temp')
    expect((await api.session.getById('carried'))?.workingDirectory).toBe('/own/workspace')

    // 非成员自带目录：迁入项目仍保留自身快照，成员期间读项目根；迁出立即恢复自带路径
    expect(await api.session.updateProject({ id: 'carried', projectId: 'p1' })).toEqual({
      success: true
    })
    expect((await api.session.getById('carried'))?.workingDirectory).toBe('/work/alpha')
    expect((await api.session.getById('carried'))?.settings.workingDirectory).toBe('/own/workspace')
    expect(await api.session.updateProject({ id: 'carried', projectId: null })).toEqual({
      success: true
    })
    expect((await api.session.getById('carried'))?.workingDirectory).toBe('/own/workspace')
    expect(workdirAclTarget(await api.session.listAcl('carried'))).toBe('/own/workspace')

    // 项目路径更新：成员/fork 实时新根；bot/子会话/ref 快照批量同步；临时/自带目录不动
    events.length = 0
    expect(await api.project.update({ id: 'p1', path: '/work/beta' })).toEqual({
      success: true
    })
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/beta')
    expect(workdirAclTarget(await api.session.listAcl('member'))).toBe('/work/beta')
    expect((await api.session.getById('fork'))?.workingDirectory).toBe('/work/beta')
    expect((await api.session.getById('fork'))?.settings.workingDirectory).toBe('/fork/workspace')
    for (const id of ['bot', 'bot-child', 'ref']) {
      const session = await api.session.getById(id)
      expect(session?.workingDirectory, id).toBe('/work/beta')
      expect(session?.settings.workingDirectory, id).toBe('/work/beta')
    }
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/own/temp')
    expect((await api.session.getById('carried'))?.workingDirectory).toBe('/own/workspace')
    expect(events.filter((event) => event.type === 'project.changed')).toEqual([
      { type: 'project.changed' }
    ])

    // 删除项目：成员被级联删除；bot/ref 保留并回退到已提交 project path 的快照
    expect(await api.project.delete({ id: 'p1' })).toEqual({ success: true })
    expect(await api.session.getById('member')).toBeNull()
    expect(await api.session.getById('fork')).toBeNull()
    for (const id of ['bot', 'bot-child', 'ref']) {
      const session = await api.session.getById(id)
      expect(session?.workingDirectory, id).toBe('/work/beta')
      expect(session?.settings.workingDirectory, id).toBe('/work/beta')
    }
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/own/temp')
    expect((await api.session.getById('carried'))?.workingDirectory).toBe('/own/workspace')

    const reloaded = await reloadApi(mode)
    for (const id of ['bot', 'bot-child', 'ref']) {
      const session = await reloaded.session.getById(id)
      expect(session?.workingDirectory, id).toBe('/work/beta')
      expect(session?.settings.workingDirectory, id).toBe('/work/beta')
    }
    expect((await reloaded.session.getById('temp'))?.workingDirectory).toBe('/own/temp')
    expect((await reloaded.session.getById('carried'))?.workingDirectory).toBe('/own/workspace')
    expect(mocks.client.realpath).not.toHaveBeenCalled()
    off()
  })
})

describe('iOS session workingDirectory · 批量写确认交叉（native）', () => {
  it('WORKDIR-02b native 路径批量中 bot 行 RAISE(IGNORE)：项目路径/成员/bot/临时都不变、无事件；修复后重试全生效', async () => {
    await openMode('native')
    await seedProject('native', 'p1', '/work/alpha')
    await seedSessions('native', [
      makeSession('member', { projectId: 'p1' }),
      makeSession('bot', {
        settings: { bot: 'helper', workProject: 'p1', workingDirectory: '/old/snapshot' }
      }),
      makeSession('temp', { settings: { workingDirectory: '/own/temp' } })
    ])
    const db = await openAppDatabase()
    const api = await createApi()
    const { events, off } = subscribe(api)
    await db.exec(
      "CREATE TRIGGER ignore_bot_path BEFORE UPDATE ON sessions WHEN OLD.id = 'bot' AND NEW.settings <> OLD.settings BEGIN SELECT RAISE(IGNORE); END"
    )

    await expect(api.project.update({ id: 'p1', path: '/work/beta' })).rejects.toThrow(
      /was not applied/
    )
    expect((await api.project.getById('p1'))?.path).toBe('/work/alpha')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/alpha')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/old/snapshot')
    expect((await api.session.getById('bot'))?.settings.workingDirectory).toBe('/old/snapshot')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/own/temp')
    expect(events.filter((event) => event.type === 'project.changed')).toEqual([])

    await db.exec('DROP TRIGGER ignore_bot_path')
    expect(await api.project.update({ id: 'p1', path: '/work/beta' })).toEqual({ success: true })
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/beta')
    expect((await api.session.getById('bot'))?.workingDirectory).toBe('/work/beta')
    expect((await api.session.getById('bot'))?.settings.workingDirectory).toBe('/work/beta')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/own/temp')
    expect(events.filter((event) => event.type === 'project.changed')).toEqual([
      { type: 'project.changed' }
    ])
    off()
  })
})
