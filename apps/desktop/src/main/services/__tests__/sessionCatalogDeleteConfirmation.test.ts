/**
 * 桌面 deleteSessionRow 写确认（DEL-DESK final closure）：
 *   目标行存在（plan 非 null）但最终 DELETE 实际 0 行（RAISE(IGNORE)）时，deleteSessionRow 必须明确失败，
 *   不能假装删除成功、也不能广播 listChanged；失败行保持原样，解除后重试成功并恰好广播一次。
 *   根行本来就不存在（unscoped 幂等清理）仍按 best-effort 完成，不抛错、不广播。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeHost, resetFakeHost } from './support/fakeSessionHost'

const holder = vi.hoisted(() => ({
  db: null as unknown,
  userData: '',
  projectRoot: '',
  /** 假的项目表（共享 ProjectDao 的内存替身读写它）：每个用例重置成只有 p1 */
  projects: {} as Record<
    string,
    { path: string; settings: Record<string, unknown>; [key: string]: unknown }
  >,
  /** 非空时，sessionService 删这个目录底下的东西会抛错（FW-13） */
  rmThrowsUnder: '',
  /** 最终提交边界（ProjectDao.deleteById）的测试钩子（ADM-DESK-02） */
  deleteHook: undefined as undefined | ((id: string) => Promise<void>),
  /** 下一次 findAll 失败（模拟 refresh/init 失败使 ProjectService 不 ready） */
  findAllFailOnce: false
}))

const mocks = vi.hoisted(() => ({
  listChanged: vi.fn<() => void>(),
  titleChanged: vi.fn<(id: string, title: string) => void>(),
  configChanged: vi.fn<(id: string) => void>(),
  status: new Map<string, string>()
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => holder.userData,
    getAppPath: () => holder.userData,
    isPackaged: false
  }
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const rmSync: typeof actual.rmSync = (path, options) => {
    if (holder.rmThrowsUnder && String(path).startsWith(holder.rmThrowsUnder)) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${String(path)}'`), {
        code: 'EBUSY'
      })
    }
    return actual.rmSync(path, options)
  }
  return { ...actual, rmSync, default: { ...actual, rmSync } }
})
vi.mock('../../dao/database', () => {
  class BaseDao {
    protected get db(): { prepare: (sql: string) => unknown } {
      return holder.db as { prepare: (sql: string) => unknown }
    }
    protected stmt(sql: string): unknown {
      return (holder.db as { prepare: (sql: string) => unknown }).prepare(sql)
    }
  }
  return {
    BaseDao,
    databaseManager: {
      getDb: () => holder.db,
      getSharedBusinessExecutor: () => ({})
    }
  }
})
vi.mock('@shuvix/app-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/app-storage')>()
  class FakeProjectDao {
    private writeProjectSql(
      id: string,
      row: {
        path: string
        settings: Record<string, unknown>
        archivedAt?: unknown
        createdAt?: unknown
        updatedAt?: unknown
      }
    ): void {
      const db = holder.db as { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } }
      if (!db) return
      db.prepare(
        `INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt)
         VALUES (?, ?, ?, '', ?, ?, ?, ?)`
      ).run(
        id,
        id,
        row.path,
        JSON.stringify(row.settings ?? {}),
        Number(row.archivedAt ?? 0),
        Number(row.createdAt ?? 1),
        Number(row.updatedAt ?? 1)
      )
    }
    private rows(): Array<{
      id: string
      name: string
      path: string
      systemPrompt: string
      settings: Record<string, unknown>
      archivedAt: number
      createdAt: number
      updatedAt: number
    }> {
      return Object.entries(holder.projects)
        .map(([id, row]) => ({
          id,
          name: id,
          path: row.path,
          systemPrompt: '',
          settings: row.settings,
          archivedAt: Number(row.archivedAt ?? 0),
          createdAt: Number(row.createdAt ?? 1),
          updatedAt: Number(row.updatedAt ?? 1)
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
    }
    async findAll(): Promise<ReturnType<FakeProjectDao['rows']>> {
      if (holder.findAllFailOnce) {
        holder.findAllFailOnce = false
        throw new Error('project snapshot refresh failed')
      }
      return this.rows()
    }
    async findById(id: string): Promise<ReturnType<FakeProjectDao['rows']>[number] | undefined> {
      return this.rows().find((row) => row.id === id)
    }
    async findByPath(
      path: string
    ): Promise<ReturnType<FakeProjectDao['rows']>[number] | undefined> {
      return this.rows().find((row) => row.path === path)
    }
    async insert(project: {
      id: string
      path: string
      settings: Record<string, unknown>
      archivedAt: number
      createdAt: number
      updatedAt: number
    }): Promise<void> {
      if (holder.projects[project.id]) throw new Error(`Duplicate project: ${project.id}`)
      holder.projects[project.id] = {
        path: project.path,
        settings: project.settings,
        archivedAt: project.archivedAt,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      }
      this.writeProjectSql(project.id, holder.projects[project.id])
    }
    async update(
      id: string,
      fields: Partial<{ path: string; settings: Record<string, unknown>; archivedAt: number }>,
      updatedAt: number
    ): Promise<void> {
      const row = holder.projects[id]
      if (!row) return
      Object.assign(row, fields, { updatedAt })
      this.writeProjectSql(id, row)
    }
    async deleteById(id: string): Promise<void> {
      await holder.deleteHook?.(id)
      const row = (holder.db as DatabaseSync)
        .prepare('SELECT 1 AS present FROM sessions WHERE projectId = ? LIMIT 1')
        .get(id) as { present: number } | undefined
      if (row) throw new actual.ProjectHasMembersError(id)
      delete holder.projects[id]
      ;(holder.db as DatabaseSync).prepare('DELETE FROM projects WHERE id = ?').run(id)
    }
  }
  return { ...actual, ProjectDao: FakeProjectDao }
})
vi.mock('../../dao/providerDao', () => ({
  providerDao: {
    findModelsByProvider: () => [],
    findEnabled: () => [],
    findEnabledModels: () => []
  }
}))
vi.mock('../../dao/settingsDao', () => ({
  settingsDao: { findByKey: () => undefined },
  desktopSettingsReady: Promise.resolve(44)
}))
vi.mock('../../dao/projectDao', () => ({
  installProjectDaoFacade: vi.fn(),
  projectDao: {
    pick: (id: string) =>
      holder.projects[id] ? { id, name: id, ...holder.projects[id] } : undefined,
    findAll: () =>
      Object.entries(holder.projects).map(([id, row]) => ({
        id,
        name: id,
        systemPrompt: '',
        archivedAt: 0,
        createdAt: 1,
        updatedAt: 1,
        ...row
      })),
    findById: (id: string) => (holder.projects[id] ? { id, ...holder.projects[id] } : undefined),
    findByPath: (path: string) => {
      const hit = Object.entries(holder.projects).find(([, row]) => row.path === path)
      return hit ? { id: hit[0], ...hit[1] } : undefined
    },
    // projectService.update / delete 落到这两个（BW-2）
    update: (id: string, patch: { path?: string }) => {
      if (holder.projects[id] && patch.path !== undefined) holder.projects[id].path = patch.path
    },
    deleteById: (id: string) => {
      delete holder.projects[id]
    }
  }
}))
vi.mock('../../dao/httpLogDao', () => ({ httpLogDao: { deleteBySessionId: vi.fn() } }))
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../../i18n', () => ({
  t: (key: string, vars?: Record<string, string>) =>
    vars?.title !== undefined ? `${vars.title} · fork` : key
}))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: mocks.configChanged,
  broadcastSessionListChanged: mocks.listChanged,
  broadcastSessionTitleChanged: mocks.titleChanged
}))
vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: { broadcast: vi.fn() }
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn(async () => {}) } }))
vi.mock('../toolAggregator', () => ({ filterAvailableTools: (tools: string[]) => tools }))
vi.mock('../agentService', () => ({
  agentService: { getProfile: (name: string) => ({ name }), isSessionProfile: () => true }
}))
vi.mock('../bgTaskService', () => ({ killBySession: vi.fn(), setBgTaskNotifier: vi.fn() }))
vi.mock('../subSessionRunner', () => ({
  sessionRunStatus: (id: string) => mocks.status.get(id) ?? 'idle'
}))
vi.mock('../../agents/agentHost', () => ({ resolveProfileModelSpec: vi.fn() }))
// 会话权限表（services/acl）是真的（落在同一个内存库的 session_acl 上）：建会话 / fork 时按会话的工作目录
// 派生行 —— 读工作目录走的是真的 getTempWorkspace，所以哪些文件夹被建出来也算在它头上。派生行要的
// 「会话自己的目录」按 id 拼（真的那份要 realpath）；知识库与技能目录一个都没有
vi.mock('../sandbox', () => ({
  cleanupSession: vi.fn(),
  sessionOwnDirsView: (sid: string, workingDirectory: string) => ({
    workdir: workingDirectory,
    workspaceUnsuitable: null,
    tmp: `/sandbox-tmp/${sid}`,
    artifacts: `/artifacts/${sid}`,
    toolResults: `/tool-results/${sid}`
  }),
  settingDirForAcl: () => null
}))
vi.mock('../knowledge/sessionBundle', () => ({ enabledTargets: () => [] }))
vi.mock('../skillService', () => ({ skillService: { enabledSkillRoots: () => [] } }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))

import { HARNESS_V3_JSONL } from '@shuvix/chat-protocol/sessionStorageKind'
import { migrations } from '../../dao/migrations'
import { sessionRecords } from '../sessionRecords'
import { sessionService } from '../sessionService'
import { projectService } from '../projectService'
import { sessionAcl } from '../acl'
import { clearMemoryAclForTests } from '../acl/store'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

let root: string
const ORIGINAL_HOME = process.env.HOME

beforeAll(async () => {
  const projectModule = await import('../projectService')
  projectModule.installProjectSessionDeletion((sessionId, scope) =>
    sessionService.delete(sessionId, scope)
  )
  await projectModule.desktopProjectsReady()
})

function addTransactionShim(db: DatabaseSync): void {
  if (typeof (db as unknown as { transaction?: unknown }).transaction === 'function') return
  Object.defineProperty(db, 'transaction', {
    configurable: true,
    value: <T extends unknown[]>(fn: (...args: T) => void) => {
      return (...args: T): void => {
        db.exec('BEGIN')
        try {
          fn(...args)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      }
    }
  })
}

function insertRawSession(
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    settings?: Record<string, unknown> | string
    title?: string
    createdAt?: number
    updatedAt?: number
    lastActiveAt?: number
    storageKind?: string
  } = {}
): void {
  ;(holder.db as DatabaseSync)
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      over.title ?? id,
      over.projectId ?? null,
      over.parentId ?? null,
      over.storageKind ?? HARNESS_V3_JSONL,
      typeof over.settings === 'string' ? over.settings : JSON.stringify(over.settings ?? {}),
      over.createdAt ?? 1,
      over.updatedAt ?? 20,
      over.lastActiveAt ?? 3
    )
}

function rowOf(id: string): Record<string, unknown> | undefined {
  return (holder.db as DatabaseSync).prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-catalog-delete-'))
  const db = new DatabaseSync(join(root, 'test.sqlite'))
  addTransactionShim(db)
  for (const migration of migrations) migration.up(db as unknown as Db)
  holder.db = db
  holder.userData = join(root, 'userData')
  mkdirSync(holder.userData, { recursive: true })
  holder.projectRoot = join(root, 'project-root')
  mkdirSync(holder.projectRoot, { recursive: true })
  holder.projects = { p1: { path: holder.projectRoot, settings: {} } }
  ;(holder.db as DatabaseSync)
    .prepare(
      "INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES ('p1', 'p1', ?, '', '{}', 0, 1, 1)"
    )
    .run(holder.projectRoot)
  holder.rmThrowsUnder = ''
  holder.deleteHook = undefined
  holder.findAllFailOnce = false
  process.env.HOME = join(root, 'home')
  sessionRecords.clearEphemeralForTests()
  sessionAcl.forgetReconciled()
  clearMemoryAclForTests()
  resetFakeHost()
  mocks.listChanged.mockReset()
  mocks.titleChanged.mockReset()
  mocks.configChanged.mockReset()
  mocks.status.clear()
  await projectService.init()
  vi.spyOn(sessionService, 'rebuildSystemPrompt').mockResolvedValue({ success: true })
})

afterEach(() => {
  process.env.HOME = ORIGINAL_HOME
  vi.restoreAllMocks()
  const db = holder.db as DatabaseSync | null
  if (db) {
    try {
      db.close()
    } catch {
      /* closed */
    }
  }
  holder.db = null
  rmSync(root, { recursive: true, force: true })
})
describe('DEL-DESK-03 deleteSessionRow write confirmation', () => {
  it('存在的行 DELETE 0 行：明确失败、行保留、零 listChanged；解除后重试成功并广播一次', async () => {
    insertRawSession('only', { projectId: 'p1', title: 'Only' })
    const db = holder.db as DatabaseSync
    db.exec(
      "CREATE TRIGGER ignore_only_delete BEFORE DELETE ON sessions WHEN OLD.id = 'only' BEGIN SELECT RAISE(IGNORE); END"
    )
    mocks.listChanged.mockClear()
    fakeHost.calls.length = 0

    await expect(sessionService.delete('only')).rejects.toThrow('Session only was not deleted')
    expect(rowOf('only')).toMatchObject({ id: 'only', title: 'Only' })
    expect(fakeHost.callsOf('delete')).toEqual(['only'])
    expect(mocks.listChanged).not.toHaveBeenCalled()

    // 带项目 scope 的删除走同一确认：同样拒绝且不广播
    await expect(sessionService.delete('only', { projectId: 'p1' })).rejects.toThrow(
      'Session only was not deleted'
    )
    expect(rowOf('only')).toMatchObject({ id: 'only', title: 'Only' })
    expect(fakeHost.callsOf('delete')).toEqual(['only', 'only'])
    expect(mocks.listChanged).not.toHaveBeenCalled()

    db.exec('DROP TRIGGER ignore_only_delete')
    await expect(sessionService.delete('only')).resolves.toBeUndefined()
    expect(rowOf('only')).toBeUndefined()
    expect(mocks.listChanged).toHaveBeenCalledTimes(1)
  })

  it('原本不存在的行：unscoped 保持 best-effort 不抛错、不广播；scoped 直接返回', async () => {
    mocks.listChanged.mockClear()
    fakeHost.calls.length = 0

    await expect(sessionService.delete('missing')).resolves.toBeUndefined()
    expect(rowOf('missing')).toBeUndefined()
    expect(mocks.listChanged).not.toHaveBeenCalled()
    expect(fakeHost.callsOf('delete')).toEqual(['missing'])

    const deletesBefore = fakeHost.callsOf('delete').length
    await expect(sessionService.delete('missing', { projectId: 'p1' })).resolves.toBeUndefined()
    expect(fakeHost.callsOf('delete').length).toBe(deletesBefore)
    expect(mocks.listChanged).not.toHaveBeenCalled()
  })

  it('树删除中途根行 DELETE 0 行：已删子行不回滚，根行明确失败且不广播根行的 listChanged', async () => {
    insertRawSession('root', { projectId: 'p1', parentId: null, createdAt: 1 })
    insertRawSession('child', { projectId: 'p1', parentId: 'root', createdAt: 2 })
    const db = holder.db as DatabaseSync
    db.exec(
      "CREATE TRIGGER ignore_root_delete BEFORE DELETE ON sessions WHEN OLD.id = 'root' BEGIN SELECT RAISE(IGNORE); END"
    )
    mocks.listChanged.mockClear()

    await expect(sessionService.delete('root')).rejects.toThrow('Session root was not deleted')
    expect(rowOf('child')).toBeUndefined()
    expect(rowOf('root')).toMatchObject({ id: 'root', projectId: 'p1' })
    // 子行确实删除并广播过；失败根行本身不再额外广播
    expect(mocks.listChanged).toHaveBeenCalledTimes(1)

    mocks.listChanged.mockClear()
    db.exec('DROP TRIGGER ignore_root_delete')
    await expect(sessionService.delete('root')).resolves.toBeUndefined()
    expect(rowOf('root')).toBeUndefined()
    expect(mocks.listChanged).toHaveBeenCalledTimes(1)
  })
})
