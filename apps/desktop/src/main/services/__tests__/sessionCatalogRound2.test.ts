import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeHost, gate, resetFakeHost } from './support/fakeSessionHost'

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

import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  SessionCatalogDao,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  planSessionDeletion,
  prepareNewSession
} from '@shuvix/app-storage'
import { KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { HARNESS_V3_JSONL } from '@shuvix/chat-protocol/sessionStorageKind'
import { migrations, runMigrations } from '../../dao/migrations'
import { sessionDao } from '../../dao/sessionDao'
import { sessionRecords } from '../sessionRecords'
import { sessionService } from '../sessionService'
import { projectService } from '../projectService'
import { applySessionMove, planSessionMove } from '../sessionMove'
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

async function seedProject(id: string, dir = `/work/${id}`): Promise<void> {
  mkdirSync(dir, { recursive: true })
  holder.projects[id] = { path: dir, settings: {} }
  ;(holder.db as DatabaseSync)
    .prepare(
      "INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, '', '{}', 0, 1, 1)"
    )
    .run(id, id, dir)
  await projectService.init()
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

function settingsOf(id: string): Record<string, unknown> {
  const row = rowOf(id)
  return row ? (JSON.parse(String(row.settings)) as Record<string, unknown>) : {}
}

function allIds(): string[] {
  return (holder.db as DatabaseSync)
    .prepare('SELECT id FROM sessions ORDER BY id')
    .all()
    .map((row) => String((row as { id: string }).id))
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-catalog-round2-'))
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

describe('MEM-DESK-01 bot / workProject membership rules on sync desktop surface', () => {
  it('SessionRecords/DAO/Service updateProjectId 返回 false、不写不广播；树移动与 sessionMove 拒绝 bot/ref', async () => {
    await seedProject('p2', join(root, 'work-p2'))
    const bot = sessionService.create(
      { title: 'Bot', bot: 'scout', workProject: 'p1' },
      { id: 'bot' }
    )
    expect(bot.projectId).toBeNull()
    insertRawSession('ref', { settings: { workProject: 'p1', enabledTools: [] } })
    const botBefore = structuredClone(rowOf('bot'))
    const refBefore = structuredClone(rowOf('ref'))
    mocks.listChanged.mockClear()

    expect(sessionRecords.updateProjectId('bot', 'p2')).toBe(false)
    expect(sessionDao.updateProjectId('bot', 'p2')).toBe(false)
    expect(sessionService.updateProjectId('bot', 'p2')).toBe(false)
    expect(sessionRecords.updateProjectId('ref', 'p2')).toBe(false)
    expect(sessionService.updateProjectId('ref', 'p2')).toBe(false)
    expect(rowOf('bot')).toEqual(botBefore)
    expect(rowOf('ref')).toEqual(refBefore)
    expect(mocks.listChanged).not.toHaveBeenCalled()

    // 树移动包含 bot/ref 行：整棵拒绝、无部分行
    insertRawSession('root', { projectId: 'p1' })
    expect(() =>
      sessionRecords.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1' },
          { id: 'bot', expectedProjectId: null }
        ],
        'p2'
      )
    ).toThrow(SessionProjectMembershipNotAllowedError)
    expect(rowOf('root')).toMatchObject({ projectId: 'p1' })
    expect(sessionRecords.findById('bot')?.projectId).toBeNull()

    // sessionMove 对 bot/ref 仍 refused
    sessionService.create({ projectId: 'p2', title: 'Caller' }, { id: 'me' })
    const planned = planSessionMove('me', ['bot', 'ref'])
    if ('error' in planned) throw new Error(planned.error)
    expect(planned.candidates).toEqual([])
    expect(planned.refused.map((item) => item.id)).toEqual(['bot', 'ref'])
    for (const refusal of planned.refused) expect(refusal.reason).toContain('belongs to a bot')
    const outcome = await applySessionMove('me', planned)
    expect(outcome.moved).toEqual([])
    expect(rowOf('bot')).toEqual(botBefore)
    expect(rowOf('ref')).toEqual(refBefore)
    expect(sessionService.rebuildSystemPrompt).not.toHaveBeenCalled()
  })
})

describe('WRT-DESK-01/02 write confirmations with RAISE(IGNORE)', () => {
  it('insert/rename/updateProjectId/updateSettings 0 行失败无半更新无事件；tree move 任一项 0 行整树回滚且不 rebuild', async () => {
    await seedProject('p2', join(root, 'work-p2'))
    insertRawSession('s1', {
      projectId: null,
      settings: { enabledTools: ['mcp:a'] },
      updatedAt: 20
    })
    const s1Before = structuredClone(rowOf('s1'))

    // insert ignore
    ;(holder.db as DatabaseSync).exec(
      'CREATE TRIGGER ignore_insert BEFORE INSERT ON sessions BEGIN SELECT RAISE(IGNORE); END'
    )
    expect(() =>
      sessionRecords.insert(prepareNewSession({ id: 'new', defaultTitle: 'N', now: 1 }))
    ).toThrow(/was not inserted/)
    expect(rowOf('new')).toBeUndefined()
    expect(allIds()).toEqual(['s1'])
    ;(holder.db as DatabaseSync).exec('DROP TRIGGER ignore_insert')

    // rename ignore
    ;(holder.db as DatabaseSync).exec(
      "CREATE TRIGGER ignore_s1 BEFORE UPDATE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )
    expect(sessionDao.updateTitle('s1', 'X', 'auto')).toBe(false)
    expect(sessionRecords.updateTitle('s1', 'X', 'auto')).toBe(false)
    expect(sessionService.updateTitle('s1', 'X', 'auto')).toBe(false)
    expect(rowOf('s1')).toEqual(s1Before)
    expect(mocks.titleChanged).not.toHaveBeenCalled()
    expect(mocks.listChanged).not.toHaveBeenCalled()

    // updateProjectId ignore
    expect(sessionDao.updateProjectId('s1', 'p1')).toBe(false)
    expect(sessionRecords.updateProjectId('s1', 'p1')).toBe(false)
    expect(sessionService.updateProjectId('s1', 'p1')).toBe(false)
    expect(rowOf('s1')).toEqual(s1Before)
    expect(mocks.listChanged).not.toHaveBeenCalled()

    // updateSettings ignore
    sessionDao.updateSettings('s1', { enabledTools: ['mcp:b'] })
    sessionRecords.updateSettings('s1', { enabledTools: ['mcp:b'] })
    expect(rowOf('s1')).toEqual(s1Before)
    ;(holder.db as DatabaseSync).exec('DROP TRIGGER ignore_s1')

    // tree move: root update / child update / root patch 各注入 RAISE(IGNORE)
    insertRawSession('root', {
      projectId: 'p1',
      createdAt: 1,
      updatedAt: 20,
      lastActiveAt: 3
    })
    insertRawSession('child', {
      projectId: 'p1',
      parentId: 'root',
      createdAt: 2,
      updatedAt: 20,
      lastActiveAt: 4
    })
    const updates = [
      { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'n.md' } },
      { id: 'child', expectedProjectId: 'p1' }
    ]
    const scenarios: Array<[string, string]> = [
      [
        'root_update',
        "CREATE TRIGGER t BEFORE UPDATE ON sessions WHEN OLD.id = 'root' AND NEW.projectId = 'p2' BEGIN SELECT RAISE(IGNORE); END"
      ],
      [
        'child_update',
        "CREATE TRIGGER t BEFORE UPDATE ON sessions WHEN OLD.id = 'child' AND NEW.projectId = 'p2' BEGIN SELECT RAISE(IGNORE); END"
      ],
      [
        'root_patch',
        "CREATE TRIGGER t BEFORE UPDATE OF settings ON sessions WHEN OLD.id = 'root' AND NEW.settings <> OLD.settings BEGIN SELECT RAISE(IGNORE); END"
      ]
    ]
    for (const [label, trigger] of scenarios) {
      ;(holder.db as DatabaseSync).exec(trigger)
      expect(() => sessionRecords.moveProjectRows(updates, 'p2'), label).toThrow(
        SessionProjectConflictError
      )
      expect(rowOf('root'), label).toMatchObject({ projectId: 'p1', updatedAt: 20 })
      expect(settingsOf('root'), label).toEqual({})
      expect(rowOf('child'), label).toMatchObject({ projectId: 'p1', updatedAt: 20 })
      ;(holder.db as DatabaseSync).exec('DROP TRIGGER t')
    }

    // 桌面 sessionMove 在 trigger 下 refused、无 rebuild/broadcast
    sessionService.create({ projectId: 'p2', title: 'Caller' }, { id: 'me' })
    ;(holder.db as DatabaseSync).exec(
      "CREATE TRIGGER t BEFORE UPDATE ON sessions WHEN OLD.id = 'root' AND NEW.projectId = 'p2' BEGIN SELECT RAISE(IGNORE); END"
    )
    const planned = planSessionMove('me', ['root'])
    if ('error' in planned) throw new Error(planned.error)
    mocks.listChanged.mockClear()
    mocks.configChanged.mockClear()
    vi.mocked(sessionService.rebuildSystemPrompt).mockClear()
    const outcome = await applySessionMove('me', planned)
    expect(outcome.moved).toEqual([])
    expect(outcome.refused.map((item) => item.id)).toEqual(['root'])
    expect(rowOf('root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(settingsOf('root')).toEqual({})
    expect(sessionService.rebuildSystemPrompt).not.toHaveBeenCalled()
    expect(mocks.listChanged).not.toHaveBeenCalled()
    expect(mocks.configChanged).not.toHaveBeenCalled()
    ;(holder.db as DatabaseSync).exec('DROP TRIGGER t')

    // 正常路径：每条成员行与 settings patch 各 1 行生效、同 now、时间戳分离
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(9_000)
    sessionRecords.moveProjectRows(updates, 'p2')
    expect(rowOf('root')).toMatchObject({
      projectId: 'p2',
      createdAt: 1,
      updatedAt: 9_000,
      lastActiveAt: 3
    })
    expect(settingsOf('root')).toEqual({ notebookPath: 'n.md' })
    expect(rowOf('child')).toMatchObject({
      projectId: 'p2',
      createdAt: 2,
      updatedAt: 9_000,
      lastActiveAt: 4
    })
    expect(settingsOf('child')).toEqual({})
    nowSpy.mockRestore()
  })
})

describe('DEL-DESK-01 ephemeral + persistent scoped deleteById', () => {
  it('ephemeral null/不匹配 scope -> false 不删不 retired；匹配 scope -> 删并 retired；持久 scope 同样', async () => {
    const emptyScope = sessionService.create({ title: 'E' }, { ephemeral: true, id: 'E' })
    expect(emptyScope.projectId).toBeNull()
    expect(sessionRecords.deleteById('E', 'p1')).toBe(false)
    expect(sessionRecords.isEphemeral('E')).toBe(true)
    expect(sessionRecords.wasEphemeral('E')).toBe(false)
    expect(sessionRecords.findById('E')).toBeDefined()

    sessionRecords.insert(
      prepareNewSession({ id: 'EP', defaultTitle: 'EP', projectId: 'p1', now: 1_000 }),
      { ephemeral: true }
    )
    expect(sessionRecords.deleteById('EP', 'p2')).toBe(false)
    expect(sessionRecords.isEphemeral('EP')).toBe(true)
    expect(sessionRecords.deleteById('EP', 'p1')).toBe(true)
    expect(sessionRecords.isEphemeral('EP')).toBe(false)
    expect(sessionRecords.wasEphemeral('EP')).toBe(true)
    expect(sessionRecords.findById('EP')).toBeUndefined()

    insertRawSession('P1', { projectId: 'p1' })
    insertRawSession('P2', { projectId: 'p2' })
    expect(sessionRecords.deleteById('P1', 'p2')).toBe(false)
    expect(rowOf('P1')).toBeDefined()
    expect(sessionDao.deleteById('P1', 'p2')).toBe(false)
    expect(sessionRecords.deleteById('P1', 'p1')).toBe(true)
    expect(rowOf('P1')).toBeUndefined()
    expect(sessionDao.deleteById('P2', 'p2')).toBe(true)
    expect(rowOf('P2')).toBeUndefined()
    expect(sessionRecords.deleteById('missing', 'p1')).toBe(false)
  })
})

describe('REN-DESK-01 unified rename results and broadcast', () => {
  it('records/DAO/service updateTitle 返回 boolean；auto 仅成功时广播一次，user/缺失/IGNORE 不广播', async () => {
    insertRawSession('s1', { title: 'Old', settings: { titleOrigin: 'auto' }, updatedAt: 20 })
    expect(sessionDao.updateTitle('s1', 'Via DAO')).toBe(true)
    expect(sessionRecords.updateTitle('s1', 'Via Records')).toBe(true)
    expect(sessionService.updateTitle('s1', 'Via Service')).toBe(true)
    expect(sessionDao.updateTitle('missing', 'X')).toBe(false)
    expect(sessionRecords.updateTitle('missing', 'X')).toBe(false)
    expect(sessionService.updateTitle('missing', 'X')).toBe(false)

    mocks.titleChanged.mockClear()
    expect(sessionService.updateTitle('s1', 'User edit', 'user')).toBe(true)
    expect(mocks.titleChanged).not.toHaveBeenCalled()
    expect(sessionService.updateTitle('s1', 'Auto edit', 'auto')).toBe(true)
    expect(mocks.titleChanged).toHaveBeenCalledTimes(1)
    expect(mocks.titleChanged).toHaveBeenCalledWith('s1', 'Auto edit')
    mocks.titleChanged.mockClear()
    expect(sessionService.updateTitle('missing', 'Missing auto', 'auto')).toBe(false)
    expect(mocks.titleChanged).not.toHaveBeenCalled()

    // RAISE(IGNORE) 0 行按失败不广播
    ;(holder.db as DatabaseSync).exec(
      "CREATE TRIGGER ignore_s1 BEFORE UPDATE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )
    expect(sessionService.updateTitle('s1', 'Ignored', 'auto')).toBe(false)
    expect(sessionDao.updateTitle('s1', 'Ignored', 'auto')).toBe(false)
    expect(sessionRecords.updateTitle('s1', 'Ignored', 'auto')).toBe(false)
    expect(mocks.titleChanged).not.toHaveBeenCalled()
    expect(rowOf('s1')?.title).toBe('Auto edit')
    ;(holder.db as DatabaseSync).exec('DROP TRIGGER ignore_s1')
  })
})

describe('DEL-DESK-02 sessionService.delete scope parity with planSessionDeletion', () => {
  it('同树选择/顺序一致、跨项目子不删、根越 scope 不清理不删不广播、宿主清理先于行删、失败可重试、不误删 bot/隐藏', async () => {
    await seedProject('p2', join(root, 'work-p2'))
    insertRawSession('root', { projectId: 'p1', parentId: null, createdAt: 1 })
    insertRawSession('child', { projectId: 'p1', parentId: 'root', createdAt: 2 })
    insertRawSession('grand', { projectId: 'p1', parentId: 'child', createdAt: 3 })
    insertRawSession('cross', { projectId: 'p2', parentId: 'root', createdAt: 4 })
    insertRawSession('hidden', { projectId: KNOWLEDGE_PROJECT_ID })
    const bot = sessionService.create(
      { title: 'Bot', bot: 'scout', workProject: 'p1' },
      { id: 'bot' }
    ).id
    const expectedPlan = planSessionDeletion(
      sessionRecords.findById('root')!,
      (id) => sessionRecords.findChildren(id),
      'p1'
    )!
    expect(expectedPlan.sessionIds).toEqual(['grand', 'child', 'root'])

    const hostOrder: string[] = []
    fakeHost.calls.length = 0
    const originalHostDelete = fakeHost.delete.bind(fakeHost)
    vi.spyOn(fakeHost, 'delete').mockImplementation(async (sessionId: string) => {
      hostOrder.push(sessionId)
      await originalHostDelete(sessionId)
    })
    const rowOrder: string[] = []
    const originalDeleteById = sessionRecords.deleteById.bind(sessionRecords)
    const scopedDeleteSpy = vi.spyOn(sessionRecords, 'deleteById')
    scopedDeleteSpy.mockImplementation((id, scopeProjectId) => {
      expect(fakeHost.callsOf('delete')).toContain(id)
      rowOrder.push(id)
      expect(scopeProjectId).toBe('p1')
      return originalDeleteById(id, scopeProjectId)
    })
    mocks.listChanged.mockClear()
    await sessionService.delete('root', { projectId: 'p1' })
    expect(hostOrder).toEqual(expectedPlan.sessionIds)
    expect(rowOrder).toEqual(expectedPlan.sessionIds)
    expect(rowOf('root')).toBeUndefined()
    expect(rowOf('child')).toBeUndefined()
    expect(rowOf('grand')).toBeUndefined()
    expect(rowOf('cross')).toBeDefined()
    expect(rowOf('hidden')).toBeDefined()
    expect(rowOf(bot)).toBeDefined()
    expect(mocks.listChanged).toHaveBeenCalled()
    scopedDeleteSpy.mockRestore()

    // 根越 scope：不清理不删行不广播
    insertRawSession('p2root', { projectId: 'p2', parentId: null })
    fakeHost.calls.length = 0
    mocks.listChanged.mockClear()
    const deleteSpy = vi.spyOn(sessionRecords, 'deleteById')
    await sessionService.delete('p2root', { projectId: 'p1' })
    expect(fakeHost.calls).toEqual([])
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(rowOf('p2root')).toBeDefined()
    expect(mocks.listChanged).not.toHaveBeenCalled()
    deleteSpy.mockRestore()

    // 失败可重试：宿主 delete 抛错保留行，清除错误后重试成功
    insertRawSession('retry-root', { projectId: 'p1', parentId: null })
    fakeHost.deleteError = new Error('host delete failed')
    await expect(sessionService.delete('retry-root', { projectId: 'p1' })).rejects.toThrow(
      'host delete failed'
    )
    expect(rowOf('retry-root')).toBeDefined()
    fakeHost.deleteError = undefined
    await sessionService.delete('retry-root', { projectId: 'p1' })
    expect(rowOf('retry-root')).toBeUndefined()
  })
})

describe('E · schema version / dual connection / prompt rebuild lock', () => {
  it('migrations 最后版本 44，runMigrations 后 PRAGMA user_version = 44，无 v45', () => {
    expect(migrations.at(-1)!.version).toBe(44)
    expect(migrations.some((migration) => migration.version >= 45)).toBe(false)
    const fresh = new Database(':memory:')
    try {
      runMigrations(fresh)
      expect(fresh.pragma('user_version', { simple: true })).toBe(44)
    } finally {
      fresh.close()
    }
  })

  it('桌面 sessionMove SQL 提交后 rebuild deferred 期间另一连接可读写；重建失败只计数不回滚归属', async () => {
    await seedProject('p2', join(root, 'work-p2'))
    sessionService.create({ projectId: 'p2', title: 'Caller' }, { id: 'me' })
    insertRawSession('root', { projectId: 'p1', parentId: null })
    insertRawSession('child', { projectId: 'p1', parentId: 'root' })
    ;(holder.db as DatabaseSync).exec('CREATE TABLE sentinel (value TEXT NOT NULL)')

    const started = gate()
    const release = gate()
    vi.mocked(sessionService.rebuildSystemPrompt).mockImplementation(async (id) => {
      if (id === 'root') {
        started.release()
        await release.promise
        return { success: false, reason: 'busy' }
      }
      return { success: true }
    })
    const planned = planSessionMove('me', ['root'])
    if ('error' in planned) throw new Error(planned.error)
    const applying = applySessionMove('me', planned)
    await started.promise
    expect(rowOf('root')).toMatchObject({ projectId: 'p2' })
    expect(rowOf('child')).toMatchObject({ projectId: 'p2' })

    const independent = new Database(join(root, 'test.sqlite'))
    independent.pragma('busy_timeout = 0')
    independent.exec('BEGIN IMMEDIATE')
    independent.prepare('INSERT INTO sentinel (value) VALUES (?)').run('during-rebuild')
    independent.exec('COMMIT')
    independent.close()

    release.release()
    const outcome = await applying
    expect(outcome.moved[0]).toMatchObject({ promptNotRebuilt: 1, directoryChanged: true })
    expect(rowOf('root')).toMatchObject({ projectId: 'p2' })
    expect(rowOf('child')).toMatchObject({ projectId: 'p2' })
  })
})

describe('E · async shared vs sync desktop parity (booleans / errors / rows)', () => {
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
  const seed = (db: Database.Database): void => {
    db.exec(schema)
    for (const id of ['p1', 'p2']) {
      db.prepare(
        'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
      ).run(id, id, `/work/${id}`, '', '{}')
    }
  }

  it('同脚本两库行一致；返回布尔、错误类与同步非 Promise', async () => {
    const syncRaw = new Database(':memory:')
    const asyncRaw = new Database(':memory:')
    seed(syncRaw)
    seed(asyncRaw)
    const asyncDao = new SessionCatalogDao(new AsyncAdapter(asyncRaw))
    ;(holder.db as DatabaseSync).close()
    holder.db = syncRaw
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(20_000)

    const normal = prepareNewSession({
      id: 's1',
      defaultTitle: 'S1',
      projectId: 'p1',
      now: 1_000
    })
    const bot = prepareNewSession({
      id: 'bot',
      defaultTitle: 'Bot',
      projectId: null,
      settings: { bot: 'scout' },
      now: 1_000
    })
    expect(sessionDao.insert(normal)).toBeUndefined()
    expect(sessionDao.insert(bot)).toBeUndefined()
    await asyncDao.insert(normal)
    await asyncDao.insert(bot)

    // rename 返回布尔（含 RAISE(IGNORE) 0 行）
    expect(sessionDao.updateTitle('s1', 'Renamed', 'auto')).toBe(true)
    await expect(asyncDao.rename('s1', 'Renamed', 'auto', 20_000)).resolves.toBe(true)
    expect(sessionDao.updateTitle('missing', 'X')).toBe(false)
    await expect(asyncDao.rename('missing', 'X', undefined, 20_000)).resolves.toBe(false)
    syncRaw.exec(
      "CREATE TRIGGER ignore_s1 BEFORE UPDATE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )
    asyncRaw.exec(
      "CREATE TRIGGER ignore_s1 BEFORE UPDATE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )
    expect(sessionDao.updateTitle('s1', 'Ignored', 'user')).toBe(false)
    await expect(asyncDao.rename('s1', 'Ignored', 'user', 20_000)).resolves.toBe(false)
    syncRaw.exec('DROP TRIGGER ignore_s1')
    asyncRaw.exec('DROP TRIGGER ignore_s1')

    // bot 成员：两边都返回 false；普通会话 expected 不符也 false
    expect(sessionDao.updateProjectId('bot', 'p2')).toBe(false)
    await expect(asyncDao.updateProjectId('bot', 'p2', 20_000)).resolves.toBe(false)
    expect(sessionDao.updateProjectId('s1', 'p2', { expectedProjectId: null })).toBe(false)
    await expect(
      asyncDao.updateProjectId('s1', 'p2', 20_000, { expectedProjectId: null })
    ).resolves.toBe(false)
    // 正常移入
    expect(sessionDao.updateProjectId('s1', 'p2', { expectedProjectId: 'p1' })).toBe(true)
    await expect(
      asyncDao.updateProjectId('s1', 'p2', 20_000, { expectedProjectId: 'p1' })
    ).resolves.toBe(true)

    // 树移动含 bot：两边同类错误
    expect(() =>
      sessionDao.moveProjectRows([{ id: 'bot', expectedProjectId: null }], 'p2')
    ).toThrow(SessionProjectMembershipNotAllowedError)
    await expect(
      asyncDao.moveProjectRows([{ id: 'bot', expectedProjectId: null }], 'p2', 20_000)
    ).rejects.toBeInstanceOf(SessionProjectMembershipNotAllowedError)

    // scope delete 返回布尔一致
    expect(sessionDao.deleteById('s1', 'p1')).toBe(false)
    await expect(asyncDao.deleteById('s1', 'p1')).resolves.toBe(false)
    expect(sessionDao.deleteById('s1', 'p2')).toBe(true)
    await expect(asyncDao.deleteById('s1', 'p2')).resolves.toBe(true)

    expect(syncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(
      asyncRaw.prepare('SELECT * FROM sessions ORDER BY id').all()
    )
    expect(sessionDao.findById('bot')).not.toBeInstanceOf(Promise)
    nowSpy.mockRestore()
    syncRaw.close()
    asyncRaw.close()
  })
})
