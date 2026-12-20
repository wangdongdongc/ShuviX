import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetFakeHost } from './support/fakeSessionHost'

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
    pick: (id: string) => (holder.projects[id] ? { ...holder.projects[id] } : undefined),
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

import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  ProjectMembershipBlockedError,
  SessionCatalogDao,
  SessionProjectConflictError,
  prepareNewSession,
  type Session
} from '@shuvix/app-storage'
import {
  CURRENT_SESSION_STORAGE_KIND,
  HARNESS_V3_JSONL
} from '@shuvix/chat-protocol/sessionStorageKind'
import { migrations } from '../../dao/migrations'
import { sessionDao } from '../../dao/sessionDao'
import { sessionRecords } from '../sessionRecords'
import { sessionAcl } from '../acl'
import { clearMemoryAclForTests } from '../acl/store'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

let sessionService: (typeof import('../sessionService'))['sessionService']
let projectService: (typeof import('../projectService'))['projectService']

const dbPath = (): string => join(root, 'test.sqlite')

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

async function seedProject(id = 'p1', path = `/work/${id}`): Promise<void> {
  holder.projects[id] = { path, settings: {} }
  ;(holder.db as DatabaseSync)
    .prepare(
      "INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, '', '{}', 0, 1, 1)"
    )
    .run(id, id, path)
}

function insertRawSession(
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    settings?: Record<string, unknown> | string
    storageKind?: string
    createdAt?: number
    updatedAt?: number
    lastActiveAt?: number
    title?: string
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
      over.updatedAt ?? 2,
      over.lastActiveAt ?? 3
    )
}

function rowIds(): string[] {
  return (holder.db as DatabaseSync)
    .prepare('SELECT id FROM sessions ORDER BY id')
    .all()
    .map((row) => String((row as { id: string }).id))
}

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
  const projectModule = await import('../projectService')
  projectService = projectModule.projectService
  projectModule.installProjectSessionDeletion((sessionId, scope) =>
    sessionService.delete(sessionId, scope)
  )
  await projectModule.desktopProjectsReady()
})

let root: string
const ORIGINAL_HOME = process.env.HOME

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-catalog-desktop-'))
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
})

afterEach(() => {
  process.env.HOME = ORIGINAL_HOME
  vi.restoreAllMocks()
  const db = holder.db as DatabaseSync | null
  if (db) {
    try {
      db.close()
    } catch {
      /* already closed */
    }
  }
  holder.db = null
  rmSync(root, { recursive: true, force: true })
})

describe('SESS-DESK-01 sync desktop facade', () => {
  it('同步门面非 Promise、同 tick 可见、共享默认值/patch/时间规则', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(5_000)
    const session = prepareNewSession({
      id: 'sync-1',
      defaultTitle: 'Default',
      projectId: 'p1',
      now: 4_000
    })
    expect(session).toMatchObject({
      storageKind: CURRENT_SESSION_STORAGE_KIND,
      createdAt: 4_000,
      updatedAt: 4_000,
      lastActiveAt: 4_000
    })
    const inserted = sessionRecords.insert(session, { ephemeral: false })
    expect(inserted).toBeUndefined()
    expect(inserted).not.toBeInstanceOf(Promise)
    const read = sessionRecords.findById('sync-1')
    expect(read).not.toBeInstanceOf(Promise)
    expect(read).toMatchObject({ id: 'sync-1', projectId: 'p1', title: 'Default' })
    expect(sessionDao.findById('sync-1')).not.toBeInstanceOf(Promise)
    expect(sessionDao.findById('sync-1')?.id).toBe('sync-1')

    const renamed = sessionRecords.updateTitle('sync-1', 'Renamed', 'auto')
    expect(renamed).toBe(true)
    expect(sessionRecords.findById('sync-1')).toMatchObject({
      title: 'Renamed',
      updatedAt: 5_000,
      settings: { titleOrigin: 'auto' }
    })
    sessionRecords.updateSettings('sync-1', {
      enabledTools: ['mcp:a'],
      knowledgeBases: ['kb']
    })
    expect(sessionRecords.findById('sync-1')?.settings).toMatchObject({
      titleOrigin: 'auto',
      enabledTools: ['mcp:a'],
      knowledgeBases: ['kb']
    })
    const moved = sessionRecords.updateProjectId('sync-1', null, { expectedProjectId: 'p1' })
    expect(moved).toBe(true)
    expect(moved).not.toBeInstanceOf(Promise)
    expect(sessionRecords.findById('sync-1')?.projectId).toBeNull()
    expect(sessionRecords.pick('sync-1', ['id', 'title'])).toEqual({
      id: 'sync-1',
      title: 'Renamed'
    })
    expect(
      sessionRecords.pickSettings('sync-1', ['enabledTools', 'missingKey'] as unknown as Array<
        keyof import('@shuvix/app-storage').SessionSettings
      >)
    ).toEqual({
      enabledTools: ['mcp:a'],
      missingKey: null
    })
    nowSpy.mockRestore()
  })
})

describe('SESS-DESK-02 create / child / fork membership', () => {
  it('valid create + child inherit project; legacy orphan parent rejected; fork source missing project rejected', async () => {
    await seedProject('p1')
    await seedProject('p2')
    const rootSession = sessionService.create({ title: 'Root', projectId: 'p1' }, { id: 'root' })
    expect(rootSession).toMatchObject({ id: 'root', projectId: 'p1' })
    const child = sessionService.create({ title: 'Child', parentId: 'root' }, { id: 'child' })
    expect(child).toMatchObject({ id: 'child', projectId: 'p1', parentId: 'root' })
    expect(sessionRecords.findById('child')?.storageKind).toBe(CURRENT_SESSION_STORAGE_KIND)

    // legacy 孤儿父行（projectId 指向不存在项目）→ 子会话被准入拒绝且不落行
    insertRawSession('orphan-parent', { projectId: 'gone', settings: { enabledTools: [] } })
    expect(() =>
      sessionService.create({ title: 'Orphan Child', parentId: 'orphan-parent' })
    ).toThrow(ProjectMembershipBlockedError)
    expect(sessionRecords.findById('orphan-child')).toBeUndefined()
    expect(rowIds()).not.toContain('orphan-child')

    // fork：有效源成功；源项目缺失拒绝且不落行
    const validFork = sessionService.insertForkRow(sessionRecords.findById('root')!, 'fork-ok')
    expect(validFork).toMatchObject({ id: 'fork-ok', projectId: 'p1' })
    insertRawSession('orphan-source', { projectId: 'gone', settings: { enabledTools: [] } })
    expect(() =>
      sessionService.insertForkRow(sessionRecords.findById('orphan-source')!, 'fork-bad')
    ).toThrow(ProjectMembershipBlockedError)
    expect(sessionRecords.findById('fork-bad')).toBeUndefined()
    expect(rowIds()).toContain('fork-ok')
  })
})

describe('SESS-DESK-05 ephemeral overlay rules', () => {
  it('不落库、列表不可见、rename/settings/touch 共享规则、touchActive 空操作、deleteById retired、moveProjectRows expected 冲突', async () => {
    await seedProject('p1')
    await seedProject('p2')
    const nowSpy = vi.spyOn(Date, 'now')
    let clock = 1_000
    nowSpy.mockImplementation(() => clock)

    const ephemeral = sessionService.create({ title: 'E' }, { ephemeral: true, id: 'E' })
    expect(ephemeral.storageKind).toBe(CURRENT_SESSION_STORAGE_KIND)
    expect(ephemeral.createdAt).toBe(1_000)
    expect(ephemeral.updatedAt).toBe(1_000)
    expect(ephemeral.lastActiveAt).toBe(1_000)
    expect(sessionRecords.isEphemeral('E')).toBe(true)
    expect(rowIds()).not.toContain('E')
    expect(sessionRecords.findAll().map((row) => row.id)).not.toContain('E')

    clock = 2_000
    sessionRecords.updateTitle('E', 'E renamed', 'auto')
    expect(sessionRecords.findById('E')).toMatchObject({
      title: 'E renamed',
      updatedAt: 2_000,
      lastActiveAt: 1_000,
      settings: { titleOrigin: 'auto' }
    })
    clock = 3_000
    sessionRecords.updateSettings('E', { enabledTools: ['mcp:a'] })
    expect(sessionRecords.findById('E')).toMatchObject({
      updatedAt: 3_000,
      settings: { titleOrigin: 'auto', enabledTools: ['mcp:a'] }
    })
    clock = 4_000
    sessionRecords.touch('E')
    expect(sessionRecords.findById('E')).toMatchObject({ updatedAt: 4_000, lastActiveAt: 1_000 })
    clock = 5_000
    sessionRecords.touchActive('E')
    expect(sessionRecords.findById('E')).toMatchObject({ updatedAt: 4_000, lastActiveAt: 1_000 })

    // pickSettings 缺键回 null
    expect(sessionRecords.pickSettings('E', ['knowledgeBases'])).toEqual({ knowledgeBases: null })

    // moveProjectRows expected 冲突 → SessionProjectConflictError；正确 expected 才更新
    expect(() =>
      sessionRecords.moveProjectRows(
        [{ id: 'E', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'n.md' } }],
        'p2'
      )
    ).toThrow(SessionProjectConflictError)
    expect(sessionRecords.findById('E')?.projectId).toBeNull()
    sessionRecords.moveProjectRows(
      [{ id: 'E', expectedProjectId: null, settingsPatch: { notebookPath: 'n.md' } }],
      'p2'
    )
    expect(sessionRecords.findById('E')).toMatchObject({
      projectId: 'p2',
      settings: { notebookPath: 'n.md' },
      updatedAt: 5_000
    })

    // deleteById：标记 retired；SQLite 从不含 E
    sessionRecords.deleteById('E')
    expect(sessionRecords.isEphemeral('E')).toBe(false)
    expect(sessionRecords.wasEphemeral('E')).toBe(true)
    expect(sessionRecords.findById('E')).toBeUndefined()
    expect(rowIds()).not.toContain('E')
    expect((holder.db as DatabaseSync).prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual(
      { n: 0 }
    )
    nowSpy.mockRestore()
  })
})

describe('SESS-DESK-06 storageKind compatibility', () => {
  it('旧 JSONL/未知值原样、新会话默认 durable-sqlite-1、查询跳过坏 JSON、旧 notebook/chromeTab 查询保持', async () => {
    await seedProject('p1')
    insertRawSession('legacy-note', {
      projectId: 'p1',
      storageKind: HARNESS_V3_JSONL,
      settings: { notebookPath: 'notes/a.md' },
      createdAt: 1
    })
    insertRawSession('legacy-tab', {
      projectId: 'p1',
      storageKind: HARNESS_V3_JSONL,
      settings: { chromeTab: { installId: 'i', runId: 'r', tabId: 1 } },
      createdAt: 2
    })
    insertRawSession('bad-json', {
      projectId: 'p1',
      storageKind: HARNESS_V3_JSONL,
      settings: '{bad',
      createdAt: 3
    })
    insertRawSession('future-kind', {
      projectId: 'p1',
      storageKind: 'durable-sqlite-9',
      settings: { notebookPath: 'x.md' },
      createdAt: 4
    })

    expect(sessionRecords.findById('legacy-note')?.storageKind).toBe(HARNESS_V3_JSONL)
    expect(sessionRecords.findById('future-kind')?.storageKind).toBe('durable-sqlite-9')
    expect(sessionRecords.findById('bad-json')?.settings).toEqual({})
    expect(sessionRecords.findLegacyWithNotebookPath().map((row) => row.id)).toEqual([
      'legacy-note'
    ])
    expect(sessionRecords.findLegacyWithChromeTab().map((row) => row.id)).toEqual(['legacy-tab'])
    expect(sessionRecords.findAll().map((row) => row.id)).toContain('bad-json')
    insertRawSession('good-wd', {
      projectId: 'p1',
      settings: { workingDirectory: '/w', tempDirOwner: 'own' }
    })
    expect(sessionRecords.existsWithWorkingDirectory('/w')).toBe(true)
    expect(sessionRecords.existsWithTempDirOwner('own')).toBe(true)

    // 新会话默认 durable-sqlite-1
    const created = sessionService.create({ title: 'New', projectId: 'p1' }, { id: 'new' })
    expect(created.storageKind).toBe(CURRENT_SESSION_STORAGE_KIND)
    expect(
      (holder.db as DatabaseSync)
        .prepare('SELECT storageKind FROM sessions WHERE id = ?')
        .get('new')
    ).toEqual({ storageKind: CURRENT_SESSION_STORAGE_KIND })

    // 旧行 storageKind 不随 rename/settings/project/touch 改变
    sessionRecords.updateTitle('legacy-note', 'Renamed', 'user')
    sessionRecords.updateSettings('legacy-note', { enabledTools: ['mcp:a'] })
    sessionRecords.updateProjectId('legacy-note', null, { expectedProjectId: 'p1' })
    sessionRecords.touch('legacy-note')
    expect(sessionRecords.findById('legacy-note')?.storageKind).toBe(HARNESS_V3_JSONL)
  })
})

describe('SESS-DESK-07 reopen / missing id / SQL fault', () => {
  it('关闭重开持久一致；缺失 id 无伪成功；SQL 故障原错传播且无事件', async () => {
    await seedProject('p1')
    sessionService.create({ title: 'Persist', projectId: 'p1' }, { id: 'PERSIST' })
    ;(holder.db as DatabaseSync).close()
    const reopened = new DatabaseSync(dbPath())
    addTransactionShim(reopened)
    holder.db = reopened
    sessionRecords.clearEphemeralForTests()
    expect(sessionRecords.findById('PERSIST')).toMatchObject({
      id: 'PERSIST',
      title: 'Persist',
      projectId: 'p1',
      storageKind: CURRENT_SESSION_STORAGE_KIND
    })
    sessionRecords.updateTitle('PERSIST', 'After reopen', 'user')
    expect(sessionRecords.findById('PERSIST')?.title).toBe('After reopen')

    // 缺失 id：无伪成功
    expect(sessionRecords.updateProjectId('missing', 'p1')).toBe(false)
    expect(sessionService.updateProjectId('missing', null)).toBe(false)
    expect(sessionRecords.pickSettings('missing', ['bot'])).toBeUndefined()
    expect(sessionRecords.pick('missing', ['id'])).toBeUndefined()
    sessionRecords.updateTitle('missing', 'x', 'user')
    sessionRecords.touch('missing')
    expect(rowIds()).toEqual(['PERSIST'])

    // SQL 故障：原错传播、无列表/标题事件
    mocks.listChanged.mockClear()
    mocks.titleChanged.mockClear()
    mocks.configChanged.mockClear()
    ;(holder.db as DatabaseSync).exec(`CREATE TRIGGER block_session_update BEFORE UPDATE ON sessions
      WHEN OLD.id = 'PERSIST' BEGIN SELECT RAISE(ABORT, 'session update blocked'); END`)
    expect(() => sessionService.updateTitle('PERSIST', 'Should Fail', 'auto')).toThrow(
      /session update blocked/
    )
    expect(sessionRecords.findById('PERSIST')?.title).toBe('After reopen')
    expect(mocks.titleChanged).not.toHaveBeenCalled()
    expect(() => sessionService.updateProjectId('PERSIST', null)).toThrow(/session update blocked/)
    expect(sessionRecords.findById('PERSIST')?.projectId).toBe('p1')
    expect(mocks.listChanged).not.toHaveBeenCalled()
    expect(mocks.configChanged).not.toHaveBeenCalled()
  })
})

describe('SESS-SQL-06 async shared vs desktop sync parity', () => {
  class AsyncAdapter implements SqliteDatabase {
    constructor(private readonly db: Database.Database) {}
    async exec(sql: string): Promise<void> {
      this.db.exec(sql)
    }
    async run(sql: string, ...params: SqliteValue[]): Promise<void> {
      this.db.prepare(sql).run(...params)
    }
    async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
      return Number(this.db.prepare(sql).run(...params).changes)
    }
    async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
      return this.db.prepare(sql).get(...params) as T | undefined
    }
    async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
      return this.db.prepare(sql).all(...params) as T[]
    }
    async close(): Promise<void> {
      if (this.db.open) this.db.close()
    }
    async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const result = await callback(this as SqliteExecutor)
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
  }

  const schema = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, systemPrompt TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}', archivedAt INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, projectId TEXT DEFAULT NULL, parentId TEXT DEFAULT NULL,
  storageKind TEXT NOT NULL DEFAULT 'harness-v3-jsonl', settings TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, lastActiveAt INTEGER NOT NULL
);`

  it('同一脚本在两库行为一致：行 / 布尔与错误 / 同步返回非 Promise', async () => {
    const syncRaw = new Database(':memory:')
    syncRaw.exec(schema)
    syncRaw
      .prepare(
        'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
      )
      .run('p1', 'p1', '/work/p1', '', '{}')
    const asyncRaw = new Database(':memory:')
    asyncRaw.exec(schema)
    asyncRaw
      .prepare(
        'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
      )
      .run('p1', 'p1', '/work/p1', '', '{}')
    const asyncAdapter = new AsyncAdapter(asyncRaw)
    const asyncDao = new SessionCatalogDao(asyncAdapter)

    ;(holder.db as DatabaseSync).close()
    holder.db = syncRaw
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000)

    const base: Session = prepareNewSession({
      id: 'root',
      defaultTitle: 'Root',
      projectId: 'p1',
      now: 1_000
    })
    const child: Session = prepareNewSession({
      id: 'child',
      defaultTitle: 'Child',
      parentId: 'root',
      projectId: 'p1',
      now: 1_000
    })
    const s1Insert = sessionDao.insert(base)
    expect(s1Insert).toBeUndefined()
    expect(s1Insert).not.toBeInstanceOf(Promise)
    await asyncDao.insert(base)
    sessionDao.insert(child)
    await asyncDao.insert(child)

    const s1Rename = sessionDao.updateTitle('root', 'R', 'auto')
    expect(s1Rename).toBe(true)
    await asyncDao.rename('root', 'R', 'auto', 10_000)
    const s1NoOrigin = sessionDao.updateTitle('root', 'R2')
    expect(s1NoOrigin).toBe(true)
    await asyncDao.rename('root', 'R2', undefined, 10_000)

    const s1Patch = sessionDao.updateSettings('root', { enabledTools: ['mcp:a'] })
    expect(s1Patch).toBe(true)
    await asyncDao.updateSettings('root', { enabledTools: ['mcp:a'] }, 10_000)
    const many = sessionDao.updateSettingsForIds(['root', 'child'], {
      knowledgeBases: ['kb'],
      bot: undefined
    })
    expect(many).toBeUndefined()
    const asyncMany = await asyncDao.updateSettingsMany(
      ['root', 'child'],
      { knowledgeBases: ['kb'], bot: undefined },
      10_000
    )
    expect(asyncMany).toBe(2)

    expect(sessionDao.touch('root')).toBeUndefined()
    await asyncDao.touch('root', 10_000)
    expect(sessionDao.touchActive('root')).toBeUndefined()
    await asyncDao.touchActive('root', 10_000)
    expect(sessionDao.updateStorageKind('child', HARNESS_V3_JSONL)).toBeUndefined()
    await asyncDao.updateStorageKind('child', HARNESS_V3_JSONL, 10_000)

    const movedSync = sessionDao.updateProjectId('root', null, { expectedProjectId: 'p1' })
    const movedAsync = await asyncDao.updateProjectId('root', null, 10_000, {
      expectedProjectId: 'p1'
    })
    expect(movedSync).toBe(true)
    expect(movedAsync).toBe(true)
    expect(movedSync).not.toBeInstanceOf(Promise)
    const conflictSync = sessionDao.updateProjectId('root', 'p1', { expectedProjectId: 'p1' })
    const conflictAsync = await asyncDao.updateProjectId('root', 'p1', 10_000, {
      expectedProjectId: 'p1'
    })
    expect(conflictSync).toBe(false)
    expect(conflictAsync).toBe(false)

    sessionDao.updateProjectId('child', null, { expectedProjectId: 'p1' })
    await asyncDao.updateProjectId('child', null, 10_000, { expectedProjectId: 'p1' })
    const moveSync = sessionDao.moveProjectRows(
      [
        { id: 'root', expectedProjectId: null, settingsPatch: { notebookPath: 'n.md' } },
        { id: 'child', expectedProjectId: null }
      ],
      'p1'
    )
    expect(moveSync).toBeUndefined()
    await asyncDao.moveProjectRows(
      [
        { id: 'root', expectedProjectId: null, settingsPatch: { notebookPath: 'n.md' } },
        { id: 'child', expectedProjectId: null }
      ],
      'p1',
      10_000
    )

    const rowsSync = syncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()
    const rowsAsync = asyncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()
    expect(rowsSync).toEqual(rowsAsync)
    expect(syncRaw.prepare('SELECT * FROM projects ORDER BY id').all()).toEqual(
      asyncRaw.prepare('SELECT * FROM projects ORDER BY id').all()
    )

    // scope 删除与错误一致
    expect(sessionDao.deleteById('child', 'p1')).toBe(true)
    expect(await asyncDao.deleteById('child', 'p1')).toBe(true)
    const missingProject = prepareNewSession({
      id: 'orphan-missing',
      defaultTitle: 'Missing',
      projectId: 'missing-project',
      now: 1_000
    })
    expect(() => sessionDao.insert(missingProject)).toThrow(ProjectMembershipBlockedError)
    await expect(asyncDao.insert(missingProject)).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    expect(syncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(
      asyncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()
    )
    await expect(
      asyncDao.moveProjectRows([{ id: 'root', expectedProjectId: null }], 'p1', 20_000)
    ).rejects.toBeInstanceOf(SessionProjectConflictError)
    expect(() =>
      sessionDao.moveProjectRows([{ id: 'root', expectedProjectId: null }], 'p1')
    ).toThrow(SessionProjectConflictError)
    expect(syncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(
      asyncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()
    )
    nowSpy.mockRestore()
    syncRaw.close()
    asyncRaw.close()
  })
})

describe('SESS-CAT-04 desktop updateTitle same rules', () => {
  it('带 origin 单条 SQL；坏 JSON + origin 无半更新；无 origin 保留旧 titleOrigin；缺失 id 无伪成功', async () => {
    insertRawSession('u1', {
      title: 'Old',
      settings: { titleOrigin: 'auto', enabledTools: ['mcp:a'] },
      updatedAt: 200
    })
    insertRawSession('bad', { title: 'Bad', settings: '{bad', updatedAt: 200 })
    const statements = holder.db as DatabaseSync
    const beforeBad = statements.prepare('SELECT * FROM sessions WHERE id = ?').get('bad')

    sessionRecords.updateTitle('u1', 'No Origin')
    expect(sessionRecords.findById('u1')).toMatchObject({
      title: 'No Origin',
      settings: { titleOrigin: 'auto', enabledTools: ['mcp:a'] }
    })
    sessionRecords.updateTitle('u1', 'With Origin', 'user')
    expect(sessionRecords.findById('u1')).toMatchObject({
      title: 'With Origin',
      settings: { titleOrigin: 'user', enabledTools: ['mcp:a'] }
    })

    // 坏 JSON + origin：抛错且行原样
    expect(() => sessionRecords.updateTitle('bad', 'Fail', 'user')).toThrow(/malformed JSON/i)
    expect(statements.prepare('SELECT * FROM sessions WHERE id = ?').get('bad')).toEqual(beforeBad)

    // 缺失 id：无伪成功、无新行
    sessionRecords.updateTitle('missing', 'Nope', 'user')
    expect(sessionRecords.findById('missing')).toBeUndefined()
  })
})
