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

import {
  ProjectMembershipBlockedError,
  SessionProjectConflictError,
  prepareNewSession
} from '@shuvix/app-storage'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { migrations } from '../../dao/migrations'
import { sessionRecords } from '../sessionRecords'
import { sessionService } from '../sessionService'
import { projectService } from '../projectService'
import { applySessionMove, planSessionMove } from '../sessionMove'
import { sessionAcl } from '../acl'
import { clearMemoryAclForTests } from '../acl/store'
import { appEventBus } from '../../utils/appEventBus'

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

async function seedProject(id: string, dir: string): Promise<void> {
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
    storageKind?: string
    title?: string
  } = {}
): void {
  ;(holder.db as DatabaseSync)
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, ?, ?, 1, 2, 3)`
    )
    .run(
      id,
      over.title ?? id,
      over.projectId ?? null,
      over.parentId ?? null,
      over.storageKind ?? 'durable-sqlite-1',
      typeof over.settings === 'string' ? over.settings : JSON.stringify(over.settings ?? {})
    )
}

function projectIdOf(id: string): string | null | undefined {
  return (holder.db as DatabaseSync).prepare('SELECT projectId FROM sessions WHERE id = ?').get(id)
    ? (
        (holder.db as DatabaseSync)
          .prepare('SELECT projectId FROM sessions WHERE id = ?')
          .get(id) as {
          projectId: string | null
        }
      ).projectId
    : undefined
}

function settingsOf(id: string): Record<string, unknown> {
  const row = (holder.db as DatabaseSync)
    .prepare('SELECT settings FROM sessions WHERE id = ?')
    .get(id) as { settings: string } | undefined
  return row ? (JSON.parse(row.settings) as Record<string, unknown>) : {}
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-catalog-move-'))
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

describe('SESS-DESK-03 sessionMove real SQL atomic tree / notebookPath / broadcasts', () => {
  it('整树原子改归属 + notebookPath 同事务；configChanged 逐条；listChanged 恰一次', async () => {
    const dir1 = join(root, 'work-p1')
    const dir2 = join(root, 'work-p2')
    await seedProject('p1', dir1)
    await seedProject('p2', dir2)
    sessionService.create({ projectId: 'p2', title: 'Caller' }, { id: 'me' })
    sessionService.create(
      { projectId: 'p1', notebookPath: 'docs/a.md', title: 'Note' },
      { id: 'note-root' }
    )
    sessionService.create({ parentId: 'note-root', title: 'Note Child' }, { id: 'note-child' })
    sessionService.create({ projectId: 'p1', title: 'Plain' }, { id: 'plain-root' })

    mocks.listChanged.mockClear()
    mocks.configChanged.mockClear()
    vi.mocked(sessionService.rebuildSystemPrompt).mockClear()
    const planned = planSessionMove('me', ['note-root', 'plain-root'])
    if ('error' in planned) throw new Error(planned.error)
    const outcome = await applySessionMove('me', planned)

    expect(outcome.refused).toEqual([])
    expect(outcome.moved.map((item) => item.id)).toEqual(['note-root', 'plain-root'])
    expect(projectIdOf('note-root')).toBe('p2')
    expect(projectIdOf('note-child')).toBe('p2')
    expect(projectIdOf('plain-root')).toBe('p2')
    expect(settingsOf('note-root').notebookPath).toBe(join(dir1, 'docs/a.md'))
    expect(settingsOf('note-child').notebookPath).toBeUndefined()
    expect(mocks.configChanged.mock.calls.map(([id]) => id)).toEqual([
      'note-root',
      'note-child',
      'plain-root'
    ])
    expect(mocks.listChanged).toHaveBeenCalledTimes(1)
    expect(vi.mocked(sessionService.rebuildSystemPrompt).mock.calls.map(([id]) => id)).toEqual([
      'note-root',
      'note-child',
      'plain-root'
    ])
  })

  it('refused 不半迁/不广播：运行中或冲突的条目保持原归属与 settings；部分成功时只广播已搬条目', async () => {
    await seedProject('p1', join(root, 'work-p1'))
    await seedProject('p2', join(root, 'work-p2'))
    sessionService.create({ projectId: 'p2', title: 'Caller' }, { id: 'me' })
    sessionService.create({ projectId: 'p1', title: 'Blocked' }, { id: 'blocked' })
    sessionService.create(
      { projectId: 'p1', notebookPath: 'docs/b.md', title: 'Conflict' },
      { id: 'conflict' }
    )
    sessionService.create({ projectId: 'p1', title: 'Good' }, { id: 'good' })

    // 全部 refused：无 SQL 变更、无 configChanged、无 listChanged
    const planned = planSessionMove('me', ['blocked'])
    if ('error' in planned) throw new Error(planned.error)
    mocks.listChanged.mockClear()
    mocks.configChanged.mockClear()
    mocks.status.set('blocked', 'running')
    const refused = await applySessionMove('me', planned)
    expect(refused.moved).toEqual([])
    expect(refused.refused.map((item) => item.id)).toEqual(['blocked'])
    expect(projectIdOf('blocked')).toBe('p1')
    expect(mocks.configChanged).not.toHaveBeenCalled()
    expect(mocks.listChanged).not.toHaveBeenCalled()

    // 部分成功：conflict 条目在真实 SQL 提交前被模拟为冲突 -> refused 且整树不半迁；good 正常搬
    const mixed = planSessionMove('me', ['conflict', 'good'])
    if ('error' in mixed) throw new Error(mixed.error)
    const originalMove = sessionRecords.moveProjectRows.bind(sessionRecords)
    let moveCalls = 0
    vi.spyOn(sessionRecords, 'moveProjectRows').mockImplementation(
      (updates, projectId, options) => {
        moveCalls += 1
        if (updates.some((update) => update.id === 'conflict')) {
          throw new SessionProjectConflictError('conflict', 'p1')
        }
        return originalMove(updates, projectId, options)
      }
    )
    mocks.listChanged.mockClear()
    mocks.configChanged.mockClear()
    const outcome = await applySessionMove('me', mixed)
    expect(moveCalls).toBe(2)
    expect(outcome.moved.map((item) => item.id)).toEqual(['good'])
    expect(outcome.refused.map((item) => item.id)).toEqual(['conflict'])
    expect(projectIdOf('conflict')).toBe('p1')
    expect(settingsOf('conflict').notebookPath).toBe('docs/b.md')
    expect(projectIdOf('good')).toBe('p2')
    expect(mocks.configChanged.mock.calls.map(([id]) => id)).toEqual(['good'])
    expect(mocks.listChanged).toHaveBeenCalledTimes(1)
  })

  it('prompt 重建挂起期间无 SQL 写锁，独立连接可读写；重建失败只计数不回滚归属', async () => {
    const dir1 = join(root, 'work-p1')
    const dir2 = join(root, 'work-p2')
    await seedProject('p1', dir1)
    await seedProject('p2', dir2)
    sessionService.create({ projectId: 'p2', title: 'Caller' }, { id: 'me' })
    sessionService.create({ projectId: 'p1', title: 'Move Me' }, { id: 'root' })
    sessionService.create({ parentId: 'root', title: 'Child' }, { id: 'child' })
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
    // SQL 已提交新归属（不在写事务中）
    expect(projectIdOf('root')).toBe('p2')
    expect(projectIdOf('child')).toBe('p2')

    // 独立连接短写立即成功
    const independent = new DatabaseSync(join(root, 'test.sqlite'))
    independent.exec('PRAGMA busy_timeout = 0')
    independent.exec('BEGIN IMMEDIATE')
    independent.prepare('INSERT INTO sentinel (value) VALUES (?)').run('during-rebuild')
    independent.exec('COMMIT')
    independent.close()

    release.release()
    const outcome = await applying
    expect(outcome.moved[0]).toMatchObject({
      id: 'root',
      subSessions: 1,
      directoryChanged: true,
      promptNotRebuilt: 1
    })
    // 重建失败不回滚归属
    expect(projectIdOf('root')).toBe('p2')
    expect(projectIdOf('child')).toBe('p2')
    expect(settingsOf('root')).toEqual({ enabledTools: [] })
  })
})

describe('SESS-DESK-04 hidden carriers / trusted / bot / legacy orphan', () => {
  it('隐藏真实载体 ensure 行；trusted 精确 hidden；bot workProject 不被误判、项目删后存活；legacy 孤儿迁出', async () => {
    await seedProject('p2', join(root, 'work-p2'))
    // 未 ensure 的 hidden 公开创建被拒且无行
    expect(() =>
      sessionService.create({ projectId: REGISTRY_NOTE_PROJECT_IDS.bot, title: 'No Carrier' })
    ).toThrow(ProjectMembershipBlockedError)
    expect(sessionRecords.findByProjectId(REGISTRY_NOTE_PROJECT_IDS.bot)).toEqual([])

    // ensureProject 建真实项目行后可公开创建成员
    await projectService.ensureProject({
      id: REGISTRY_NOTE_PROJECT_IDS.bot,
      path: join(root, 'bots-carrier')
    })
    expect(
      (holder.db as DatabaseSync)
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(REGISTRY_NOTE_PROJECT_IDS.bot)
    ).toEqual({ id: REGISTRY_NOTE_PROJECT_IDS.bot })
    const hiddenMember = sessionService.create(
      { projectId: REGISTRY_NOTE_PROJECT_IDS.bot, title: 'Bot Note' },
      { id: 'bot-note' }
    )
    expect(hiddenMember.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.bot)

    // 精确 trusted hidden 可无项目行创建；形似 id 即使 trusted 也拒绝
    sessionRecords.insert(
      prepareNewSession({
        id: 'trusted-daily',
        defaultTitle: 'Daily',
        projectId: DAILY_PROJECT_ID,
        now: 1_000
      }),
      { ephemeral: false, trustedVirtualCarrierId: DAILY_PROJECT_ID }
    )
    expect(sessionRecords.findById('trusted-daily')?.projectId).toBe(DAILY_PROJECT_ID)
    expect(() =>
      sessionRecords.insert(
        prepareNewSession({
          id: 'trusted-lookalike',
          defaultTitle: 'Lookalike',
          projectId: '__bots',
          now: 1_000
        }),
        { ephemeral: false, trustedVirtualCarrierId: '__bots' }
      )
    ).toThrow(ProjectMembershipBlockedError)
    expect(sessionRecords.findById('trusted-lookalike')).toBeUndefined()

    // bot workProject 引用：非成员、不误判；项目删后存活且使用已提交路径快照
    const bot = sessionService.create(
      { title: 'Bot', bot: 'scout', workProject: 'p1' },
      { id: 'bot-ref' }
    )
    expect(bot).toMatchObject({ projectId: null })
    expect(sessionRecords.findById('bot-ref')?.settings.workProject).toBe('p1')
    expect(sessionRecords.findByProjectId('p1').map((row) => row.id)).not.toContain('bot-ref')
    await projectService.delete('p1')
    expect(holder.projects.p1).toBeUndefined()
    expect(sessionRecords.findById('bot-ref')).toBeDefined()
    expect(sessionService.getById('bot-ref')?.workingDirectory).toBe(holder.projectRoot)

    // legacy 孤儿迁出：null / 真实项目 p2
    insertRawSession('orphan-null', { projectId: 'gone', settings: { enabledTools: [] } })
    insertRawSession('orphan-p2', { projectId: 'gone', settings: { enabledTools: [] } })
    expect(sessionService.updateProjectId('orphan-null', null)).toBe(true)
    expect(sessionService.updateProjectId('orphan-p2', 'p2')).toBe(true)
    expect(projectIdOf('orphan-null')).toBeNull()
    expect(projectIdOf('orphan-p2')).toBe('p2')
  })
})

describe('SESS-DESK-08 sessionService.delete scope / host order / failure retry', () => {
  it('根越 scope no-op、跨项目 child 不级联、先宿主清理后共享行删、scope 传给 deleteById、失败保留重试成功', async () => {
    await seedProject('p2', join(root, 'work-p2'))
    const R1 = sessionService.create({ projectId: 'p1', title: 'R1' }, { id: 'R1' }).id
    const C1 = sessionService.create({ parentId: R1, title: 'C1' }, { id: 'C1' }).id
    const X2 = sessionService.create({ parentId: R1, title: 'X2' }, { id: 'X2' }).id
    expect(sessionService.updateProjectId(X2, 'p2')).toBe(true)
    const R2 = sessionService.create({ projectId: 'p2', title: 'R2' }, { id: 'R2' }).id
    const r2Before = structuredClone(sessionRecords.findById(R2)!)
    const x2Before = structuredClone(sessionRecords.findById(X2)!)

    // 根越 scope / 非成员 scope 删除：no-op
    await sessionService.delete(R2, { projectId: 'p1' })
    await sessionService.delete(X2, { projectId: 'p1' })
    expect(sessionRecords.findById(R2)).toEqual(r2Before)
    expect(sessionRecords.findById(X2)).toEqual(x2Before)

    // 先宿主清理后共享行删；scope 条件传给 deleteById
    const originalDeleteById = sessionRecords.deleteById.bind(sessionRecords)
    const deleteByIdSpy = vi.spyOn(sessionRecords, 'deleteById')
    deleteByIdSpy.mockImplementation((id, scopeProjectId) => {
      expect(fakeHost.callsOf('delete')).toContain(id)
      return originalDeleteById(id, scopeProjectId)
    })
    mocks.listChanged.mockClear()
    await sessionService.delete(R1, { projectId: 'p1' })
    expect(sessionRecords.findById(R1)).toBeUndefined()
    expect(sessionRecords.findById(C1)).toBeUndefined()
    expect(sessionRecords.findById(X2)).toEqual(x2Before)
    expect(sessionRecords.findById(R2)).toEqual(r2Before)
    expect(deleteByIdSpy).toHaveBeenCalledWith('C1', 'p1')
    expect(deleteByIdSpy).toHaveBeenCalledWith('R1', 'p1')
    expect(fakeHost.callsOf('delete')).toEqual(expect.arrayContaining(['C1', 'R1']))
    expect(mocks.listChanged).toHaveBeenCalled()

    // 失败重试：宿主 delete 抛错保留成员与项目；清理错误后重试成功且恰一次 project.changed
    const M = sessionService.create({ projectId: 'p1', title: 'M' }, { id: 'M' }).id
    const events: string[] = []
    const off = appEventBus.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    fakeHost.deleteError = new Error('host delete failed')
    await expect(projectService.delete('p1')).rejects.toThrow('host delete failed')
    expect(sessionRecords.findById(M)).toBeDefined()
    expect(holder.projects.p1).toBeDefined()
    expect(events).toEqual([])
    fakeHost.deleteError = undefined
    await projectService.delete('p1')
    expect(sessionRecords.findById(M)).toBeUndefined()
    expect(holder.projects.p1).toBeUndefined()
    expect(holder.projects.p2).toBeDefined()
    expect(sessionRecords.findById(R2)).toBeDefined()
    expect(events).toEqual(['project.changed'])
    off()
  })
})
