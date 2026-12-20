/**
 * 临时会话（不属于任何项目）的 fork **共用源会话的工作目录** —— sessionService 这一层：`insertForkRow`
 * 写下的 `workingDirectory`、`getById` / `create`（子会话）读出来的答案，以及 `delete` 什么时候删、什么时候
 * 留着那个共用的临时工作区。
 *
 * 契约（sessionService 的 insertForkRow / delete / removeTempWorkspaceIfUnused 注释，utils/paths 的
 * tempWorkspaceOwnerOf，dao 的 existsWithWorkingDirectory）：
 *   - 无项目的源会话：fork 的 `settings.workingDirectory` = 源会话此刻解析出的工作目录（通常是它自己的
 *     `temp_workspace/<源 id>`，源会话自带了就是那一个）；项目会话的 fork 没有这个键；
 *   - fork 的 fork 指着最初那个文件夹；子会话随父会话（同一个文件夹）：临时会话的子会话共用父会话的
 *     `temp_workspace/<父 id>`，fork 下建的子会话共用 fork 借来的那一个；
 *   - 删一条会话：它自己的 `temp_workspace/<id>`，以及它借用的那一个（`workingDirectory` 正好是别的会话的
 *     `temp_workspace/<id>` 本身）—— 各自只在「主人那一行没了、也没有任何会话（库里的或活着的内存会话）
 *     的 workingDirectory 正是它」时删；用户自己的目录（md 窗口）从不删。
 *
 * 真的 SQLite（内存库跑全部迁移）、真的 sessionRecords / sessionService / sessionDao、**真的 utils/paths**
 * （electron 的 userData 与 HOME 都指到每个用例自己的临时目录）；会话运行时换成假宿主
 * （support/fakeSessionHost），其余 import 图照 sessionFork.test.ts 换成假件。`fs.rmSync` 外面包一层，
 * 只为 FW-13 能让它在临时工作区底下抛错。
 *
 *   FW-1  临时源会话 → fork 的 workingDirectory = getTempWorkspace(S) = getById(S).workingDirectory；
 *         getById(F) 同一个；projectId null、parentId 照抄；不建 temp_workspace/<F>
 *   FW-2  fork 的 fork 指着 S 的文件夹
 *   FW-3  项目源会话 → 没有 workingDirectory 键（源会话设置里带着也不抄）；getById(F) 是项目根
 *   FW-4  先删源会话 → 文件夹留着；再删 fork → 删掉（也不留 temp_workspace/<F>）
 *   FW-5  先删 fork → 留着；再删源会话 → 删掉
 *   FW-6  [S, F1, F2] 的 6 种删除次序 ×（F2 是 S 的 fork / F1 的 fork）：删两条还在，删第三条才没
 *   FW-7  F 下建的子会话 C 随 S 的文件夹；删 S 留着；删 F（级联 C）删掉；变体：S 已删，单删 C 留着，再删 F 删掉
 *   FW-8  workingDirectory 是 base / userData / base/X/sub / base/x..y / 用户目录的临时会话被删 → 哪个哨兵都在
 *   FW-9  md 窗口（内存会话）用的是用户目录（basename 像会话 id；或用户目录恰在别处的 temp_workspace/<uuid>）→ 删它都不动
 *   FW-10 md 窗口的目录正是 S 的文件夹：它活着时删 S → 留着；再删它 → 删掉（钉住现状）
 *   FW-11 md 窗口在 base/S/docs：删它什么都不删；删 S 连 docs 一起删掉（两种次序，钉住现状）
 *   FW-12 回归：没有 fork 的临时会话删掉自己的文件夹；删项目会话（及其 fork）不碰项目根
 *   FW-13 rmSync 抛错不让 delete 失败
 *   FW-14 Promise.all([delete(S), delete(F)]) → 两行都没了，文件夹删掉
 *   FW-15 settings 是坏 JSON 的一行照样删得掉（delete 先读借用的工作目录，读不出来就当没借用）
 *   FW-16 临时会话 P 的子会话 C：workingDirectory = P 的临时工作区（P 没问过也建出来），不建 temp_workspace/<C>，
 *         权限表的工作目录行就是它；删 P（级联 C）删掉；单删 C 留着，再删 P 删掉；内存父会话同样；
 *         项目父会话不写键也不建 temp_workspace/<P>；父指针落空 → 退回 C 自己的临时工作区
 *
 * bot 会话只归属 bot，项目只是它的工作位置（引用 `settings.workProject` + 路径快照 `settings.workingDirectory`，
 * chat-protocol `projectContextIdOf`）：
 *   BW-1  create({bot, workProject}) → projectId null、引用 + 快照；getById 是项目根；不在 findByProjectId 里；
 *         权限表的工作目录行是项目根；workProject 先于 projectId；旧入口只给 projectId 也记成引用；笔记本 bot 仍是成员
 *   BW-2  项目行被删 → 会话还在，退回快照；项目改路径 → 快照跟着搬（projectService.update），之后再删项目退回的是新路径；
 *         别的会话（成员、临时、引用别的项目）的设置不动
 *   BW-3  子会话、fork 抄引用与快照；项目删了之后的 fork / 子会话用快照；临时 bot 会话的子会话共用父会话的临时工作区
 *   BW-4  项目根里的哨兵文件经得起删 bot 会话、它的子会话与 fork（项目在或不在都一样）
 *
 * 会话的临时目录（沙箱模块的 `cleanupSession(<id>)` 删的那个，按 id 起名）—— fork 借源会话的（`settings.tempDirOwner`，
 * 2026-11-06：人设里冻结着那条路径），用它的最后一条会话被删时才删（这里看 `cleanupSession` 被叫到的 id）：
 *   FT-7  (C7)  S 有 fork F 时删 S → 不删 S 的临时目录
 *   FT-8  (C8)  再删 F → 删 S 的
 *   FT-9  (C9)  S + F1 + F2（F2 是 F1 的 fork，主人仍是 S）：删 F1、F2 之后才在删 S 时删
 *   FT-10 (C10) 没有 fork 的会话：删它就删它自己的
 *   FT-11 (C11) settings 是坏 JSON 的一行：照样删完，自己的临时目录也删
 *   FT-12 (C12) 临时会话 + fork：临时工作区与临时目录各自「最后一个用它的删掉时才删」，两种次序都对
 *
 * 子会话也借父会话的临时目录（create 写 `settings.tempDirOwner`，有没有项目都一样；2026-11-06 coding probe：父会话
 * 交代任务时写的是自己临时目录里的路径）：
 *   ST-1 项目父会话 P、临时父会话 T 的子会话 → tempDirOwner = P / T
 *   ST-2 孙会话、fork 的子会话、子会话的 fork → 都指向最初的主人
 *   ST-3 父指针指向不存在的行 → 不写这个键（用自己的）
 *   ST-4 单删子会话 C → 不删 P 的；再删 P → 删一次
 *   ST-5 删 P 级联 C → P 的删一次
 *   ST-6 内存父会话：子会话也是内存会话、借着 P 的；existsWithTempDirOwner 看得见内存行；删 P → 删
 *   ST-7 这个键出现前建的子会话（行里没有它）：删它删自己的，不动 P 的
 *
 * 摆给用户看的图的快照（`<userData>/shown/<id>/`，show_image；真的 utils/paths）随会话删除：
 *   DEL-1 delete(S) 删 shown/S；shown/T 与 shown/ 本身都在
 *   DEL-2 删 fork F 不动 shown/S
 *   DEL-3 删父会话 P 级联：子会话 C 的 shown/C 也删掉
 *   DEL-4 内存会话删掉时它的 shown/<id> 也删掉
 *   DEL-5 rmSync 在 shown/ 底下抛错 → delete 照样 resolve、行没了、沙箱清理照样调到（同 FW-13）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  listChanged: vi.fn<() => void>()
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
  broadcastSessionConfigChanged: vi.fn(),
  broadcastSessionListChanged: mocks.listChanged,
  broadcastSessionTitleChanged: vi.fn()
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

import { ProjectMembershipBlockedError } from '@shuvix/app-storage'
import { KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { migrations } from '../../dao/migrations'
import type { Session, SessionSettings } from '../../dao/types'
import { getTempWorkspace, getTempWorkspaceBase } from '../../utils/paths'
import { sessionRecords } from '../sessionRecords'
import { appEventBus } from '../../utils/appEventBus'
import { sessionAcl } from '../acl'
import { clearMemoryAclForTests } from '../acl/store'
import { cleanupSession as cleanupSandboxSession } from '../sandbox'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

let sessionService: (typeof import('../sessionService'))['sessionService']
let projectService: (typeof import('../projectService'))['projectService']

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
  const db = new DatabaseSync(':memory:')
  // node:sqlite 没有 better-sqlite3 的 db.transaction 包装；给测试库补上同样的同步事务语义，
  // 让真实 sessionDao.updateSettingsForIds 的单事务路径照常执行。
  if (typeof (db as unknown as { transaction?: unknown }).transaction !== 'function') {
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
  for (const m of migrations) m.up(db as unknown as Db)
  holder.db = db
  root = mkdtempSync(join(tmpdir(), 'shuvix-fork-ws-'))
  holder.userData = join(root, 'userData')
  mkdirSync(holder.userData, { recursive: true })
  holder.projectRoot = join(root, 'project-root')
  mkdirSync(holder.projectRoot, { recursive: true })
  writeFileSync(join(holder.projectRoot, 'README.md'), '# project\n')
  holder.projects = { p1: { path: holder.projectRoot, settings: {} } }
  db.prepare(
    "INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES ('p1', 'p1', ?, '', '{}', 0, 1, 1)"
  ).run(holder.projectRoot)
  holder.rmThrowsUnder = ''
  holder.deleteHook = undefined
  holder.findAllFailOnce = false
  process.env.HOME = join(root, 'home')
  sessionRecords.clearEphemeralForTests()
  // 权限表的对账记忆是进程级的：每个用例一个新库，同一个会话 id 得重新对一次
  sessionAcl.forgetReconciled()
  clearMemoryAclForTests()
  resetFakeHost()
  mocks.listChanged.mockReset()
  await projectService.init()
})

afterEach(() => {
  holder.rmThrowsUnder = ''
  holder.deleteHook = undefined
  holder.findAllFailOnce = false
  process.env.HOME = ORIGINAL_HOME
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

// ─── 小工具 ─────────────────────────────────────

const base = (): string => getTempWorkspaceBase()
const tempOf = (id: string): string => join(base(), id)

/** 一条普通的临时会话（create 出来的，不属于项目），id 由调用方定好记 */
function createTemp(id: string, patch: { parentId?: string } = {}): string {
  return sessionService.create({ title: id, ...patch }, { id }).id
}

/** 源会话的工作目录（getById 解析，真的 getTempWorkspace 会把它建出来）里放一个哨兵文件 */
function seedSentinel(sessionId: string): string {
  const dir = sessionService.getById(sessionId)!.workingDirectory as string
  writeFileSync(join(dir, 'keep.txt'), sessionId)
  return dir
}

/** insertForkRow(源会话此刻的行, forkId) */
function forkOf(sourceId: string, forkId: string): string {
  const source = sessionRecords.findById(sourceId)
  if (!source) throw new Error(`no source ${sourceId}`)
  return sessionService.insertForkRow(source, forkId).id
}

/** 越过 create 直接插一行（任意 settings） */
function insertRaw(id: string, patch: Partial<Session> = {}, ephemeral = false): string {
  const row: Session = {
    id,
    title: id,
    projectId: null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: { enabledTools: [] },
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    ...patch
  }
  // Legacy fixtures may deliberately insert an orphan row whose project is already gone;
  // production writes go through sessionRecords.insert and its conditional membership SQL.
  if (!ephemeral && row.projectId && !holder.projects[row.projectId]) {
    ;(holder.db as DatabaseSync)
      .prepare(
        'INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        row.id,
        row.title,
        row.projectId,
        row.parentId,
        row.storageKind ?? 'harness-v3-jsonl',
        JSON.stringify(row.settings ?? {}),
        row.createdAt,
        row.updatedAt,
        row.lastActiveAt
      )
    return id
  }
  sessionRecords.insert(row, { ephemeral })
  return id
}

/** 一个目录连同哨兵文件还在 */
function expectKept(dir: string, content?: string): void {
  expect(existsSync(dir)).toBe(true)
  if (content !== undefined) expect(readFileSync(join(dir, 'keep.txt'), 'utf-8')).toBe(content)
}

function writeSentinel(dir: string, content: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'keep.txt'), content)
  return dir
}

// ─── FW-1..3：fork 的那一行 ─────────────────────────

describe('FW-1..3 the fork row points at the source working folder', () => {
  it('FW-1 temp source → settings.workingDirectory = getTempWorkspace(S) = getById(S).workingDirectory; getById(F) the same; projectId null, parentId null; no temp_workspace/<F>', () => {
    const S = createTemp('S')
    const fork = sessionService.insertForkRow(sessionRecords.findById(S)!, 'F')

    const sDir = sessionService.getById(S)!.workingDirectory
    expect(sDir).toBe(tempOf(S))
    expect(fork.settings.workingDirectory).toBe(sDir)
    expect(fork.settings.workingDirectory).toBe(getTempWorkspace(S))

    const stored = sessionRecords.findById('F')!
    expect(stored.settings.workingDirectory).toBe(sDir)
    expect(stored.projectId).toBeNull()
    expect(stored.parentId).toBeNull()
    expect(sessionService.getById('F')!.workingDirectory).toBe(sDir)
    // 共用的文件夹在（fork 一打开就能用），fork 自己的临时工作区从没被建出来
    expect(existsSync(sDir as string)).toBe(true)
    expect(existsSync(tempOf('F'))).toBe(false)
  })

  it('FW-1 the folder is resolved even when nobody asked for the source working dir before the fork', () => {
    const S = createTemp('S')
    expect(existsSync(tempOf(S))).toBe(false)
    forkOf(S, 'F')
    expect(sessionRecords.findById('F')!.settings.workingDirectory).toBe(tempOf(S))
    expect(existsSync(tempOf(S))).toBe(true)
    expect(existsSync(tempOf('F'))).toBe(false)
  })

  it('FW-1 temp sub-session source → parentId copied, and the fork shares the folder the child shares with its parent', () => {
    const P = createTemp('P')
    const C = createTemp('C', { parentId: P })
    forkOf(C, 'F')
    const stored = sessionRecords.findById('F')!
    expect(stored.parentId).toBe(P)
    expect(stored.projectId).toBeNull()
    expect(stored.settings.workingDirectory).toBe(tempOf(P))
    expect(sessionService.getById('F')!.workingDirectory).toBe(tempOf(P))
    expect(existsSync(tempOf(C))).toBe(false)
    expect(existsSync(tempOf('F'))).toBe(false)
  })

  it('FW-2 a fork of a fork points at the original folder, not at the first fork', () => {
    const S = createTemp('S')
    forkOf(S, 'F1')
    forkOf('F1', 'F2')
    expect(sessionRecords.findById('F2')!.settings.workingDirectory).toBe(tempOf(S))
    expect(sessionService.getById('F2')!.workingDirectory).toBe(tempOf(S))
    expect(existsSync(tempOf('F1'))).toBe(false)
    expect(existsSync(tempOf('F2'))).toBe(false)
  })

  it('FW-3 project source → no workingDirectory key even when the source settings carry one; getById(F) is the project root', () => {
    const S = sessionService.create({ projectId: 'p1' }, { id: 'S' }).id
    sessionRecords.updateSettings(S, { workingDirectory: '/somewhere/else' })
    expect(sessionRecords.findById(S)!.settings.workingDirectory).toBe('/somewhere/else')

    const fork = sessionService.insertForkRow(sessionRecords.findById(S)!, 'F')
    expect(fork.settings).not.toHaveProperty('workingDirectory')
    expect(sessionRecords.findById('F')!.settings).not.toHaveProperty('workingDirectory')
    expect(sessionRecords.findById('F')!.projectId).toBe('p1')
    expect(sessionService.getById('F')!.workingDirectory).toBe(holder.projectRoot)
    expect(existsSync(tempOf(S))).toBe(false)
    expect(existsSync(tempOf('F'))).toBe(false)
  })
})

// ─── FW-4..7：删除次序 ─────────────────────────

describe('FW-4..7 the shared folder lives until its last user is deleted', () => {
  it('FW-4 source first → kept; then the fork → removed, and no temp_workspace/<F> left', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    forkOf(S, 'F')

    await sessionService.delete(S)
    expect(sessionRecords.findById(S)).toBeUndefined()
    expectKept(sDir, S)
    // fork 照旧在那儿工作
    expect(sessionService.getById('F')!.workingDirectory).toBe(sDir)

    await sessionService.delete('F')
    expect(sessionRecords.findById('F')).toBeUndefined()
    expect(existsSync(sDir)).toBe(false)
    expect(existsSync(tempOf('F'))).toBe(false)
  })

  it('FW-5 fork first → kept; then the source → removed', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    forkOf(S, 'F')

    await sessionService.delete('F')
    expectKept(sDir, S)
    expect(existsSync(tempOf('F'))).toBe(false)

    await sessionService.delete(S)
    expect(existsSync(sDir)).toBe(false)
  })

  const ORDERS: Array<[string, string, string]> = [
    ['S', 'F1', 'F2'],
    ['S', 'F2', 'F1'],
    ['F1', 'S', 'F2'],
    ['F1', 'F2', 'S'],
    ['F2', 'S', 'F1'],
    ['F2', 'F1', 'S']
  ]
  it.each(
    (['S', 'F1'] as const).flatMap((f2Source) =>
      ORDERS.map((order) => [f2Source, order.join(' → '), order] as const)
    )
  )(
    'FW-6 F2 forked from %s, delete order %s: kept after two deletes, gone after the third',
    async (f2Source, _label, order) => {
      createTemp('S')
      const sDir = seedSentinel('S')
      forkOf('S', 'F1')
      forkOf(f2Source, 'F2')
      expect(sessionRecords.findById('F2')!.settings.workingDirectory).toBe(sDir)

      await sessionService.delete(order[0])
      expectKept(sDir, 'S')
      await sessionService.delete(order[1])
      expectKept(sDir, 'S')
      await sessionService.delete(order[2])
      expect(existsSync(sDir)).toBe(false)
      for (const id of ['S', 'F1', 'F2']) {
        expect(sessionRecords.findById(id)).toBeUndefined()
        if (id !== 'S') expect(existsSync(tempOf(id))).toBe(false)
      }
    }
  )

  it("FW-7 a sub-session C created under the fork inherits S's folder; deleting S keeps it; deleting F (cascading C) removes it", async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    forkOf(S, 'F')
    const C = sessionService.create({ parentId: 'F' }, { id: 'C' }).id
    expect(sessionRecords.findById(C)!.settings.workingDirectory).toBe(sDir)
    expect(sessionService.getById(C)!.workingDirectory).toBe(sDir)
    expect(existsSync(tempOf(C))).toBe(false)

    await sessionService.delete(S)
    expectKept(sDir, S)

    await sessionService.delete('F')
    expect(sessionRecords.findById('F')).toBeUndefined()
    expect(sessionRecords.findById(C)).toBeUndefined()
    expect(existsSync(sDir)).toBe(false)
    expect(existsSync(tempOf('F'))).toBe(false)
    expect(existsSync(tempOf(C))).toBe(false)
  })

  it('FW-7 variant: S gone, deleting C alone keeps the folder (F still uses it); then deleting F removes it', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    forkOf(S, 'F')
    const C = sessionService.create({ parentId: 'F' }, { id: 'C' }).id

    await sessionService.delete(S)
    await sessionService.delete(C)
    expect(sessionRecords.findById(C)).toBeUndefined()
    expectKept(sDir, S)

    await sessionService.delete('F')
    expect(existsSync(sDir)).toBe(false)
  })
})

// ─── FW-8 / FW-9：不是临时工作区的目录从不删 ─────────────────

describe('FW-8/9 folders that are not exactly some session temp workspace are never removed', () => {
  /** 一圈哨兵：base 本身、userData、一个没有行的会话文件夹里的子目录、名字不安全的兄弟、另一个没有行的会话文件夹、用户目录 */
  function seedSentinels(): Record<string, string> {
    return {
      base: writeSentinel(base(), 'base'),
      userData: writeSentinel(holder.userData, 'userData'),
      goneSub: writeSentinel(join(base(), 'GONE', 'sub'), 'goneSub'),
      gone: writeSentinel(join(base(), 'GONE'), 'gone'),
      unsafe: writeSentinel(`${base()}/x..y`, 'unsafe'),
      other: writeSentinel(join(base(), 'OTHER'), 'other'),
      user: writeSentinel(join(root, 'Users', 'me', 'docs'), 'user')
    }
  }

  it.each<[string, (s: Record<string, string>) => string]>([
    ['the temp_workspace base itself', (s) => s.base!],
    ['<userData>', (s) => s.userData!],
    ['a subfolder of a session folder whose row is gone', (s) => s.goneSub!],
    ['a base child whose name is not a safe session id', (s) => s.unsafe!],
    ['a user folder', (s) => s.user!]
  ])(
    'FW-8 a temp row whose workingDirectory is %s → deleting it leaves every sentinel in place',
    async (_label, pick) => {
      const sentinels = seedSentinels()
      insertRaw('R', { settings: { enabledTools: [], workingDirectory: pick(sentinels) } })

      await sessionService.delete('R')

      expect(sessionRecords.findById('R')).toBeUndefined()
      for (const [name, dir] of Object.entries(sentinels)) expectKept(dir, name)
      expect(existsSync(tempOf('R'))).toBe(false)
    }
  )

  it('FW-9 a markdown window (in-memory session) on a user folder with a uuid-like name → deleting it leaves the folder, and the same-named base child, alone', async () => {
    const UUID = '019a1b2c-3d4e-7f60-8a9b-0c1d2e3f4a5b'
    const userDir = writeSentinel(join(root, 'Users', 'me', UUID), 'user')
    writeFileSync(join(userDir, 'a.md'), '# mine\n')
    const sameName = writeSentinel(tempOf(UUID), 'same-name')

    const M = sessionService.create(
      { title: 'a.md', notebookPath: 'a.md' },
      { ephemeral: true, workingDirectory: userDir }
    )
    expect(sessionRecords.isEphemeral(M.id)).toBe(true)
    await sessionService.delete(M.id)

    expectKept(userDir, 'user')
    expect(readFileSync(join(userDir, 'a.md'), 'utf-8')).toBe('# mine\n')
    expectKept(sameName, 'same-name')
    expect(existsSync(tempOf(M.id))).toBe(false)
  })

  it('FW-9 a markdown window whose user folder is literally <elsewhere>/temp_workspace/<uuid> → left alone', async () => {
    const UUID = '019a1b2c-3d4e-7f60-8a9b-0c1d2e3f4a5c'
    const userDir = writeSentinel(join(root, 'other', 'temp_workspace', UUID), 'user')
    const sameName = writeSentinel(tempOf(UUID), 'same-name')

    const M = sessionService.create(
      { title: 'a.md', notebookPath: 'a.md' },
      { ephemeral: true, workingDirectory: userDir }
    )
    await sessionService.delete(M.id)

    expectKept(userDir, 'user')
    expectKept(sameName, 'same-name')
  })
})

// ─── FW-10 / FW-11：md 窗口与临时工作区重叠（钉住现状） ─────────────────

describe('FW-10/11 markdown windows overlapping a temp workspace (current behaviour)', () => {
  it("FW-10 a markdown window whose folder is exactly S's: deleting S while it is open keeps the folder; deleting the window then removes it", async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    const M = sessionService.create(
      { title: 'a.md', notebookPath: 'a.md' },
      { ephemeral: true, workingDirectory: sDir }
    )

    await sessionService.delete(S)
    expectKept(sDir, S)

    await sessionService.delete(M.id)
    expect(existsSync(sDir)).toBe(false)
  })

  it('FW-11 a markdown window at <S folder>/docs: deleting the window removes nothing; deleting S then removes the folder', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    const docs = writeSentinel(join(sDir, 'docs'), 'docs')
    const M = sessionService.create(
      { title: 'a.md', notebookPath: 'a.md' },
      { ephemeral: true, workingDirectory: docs }
    )

    await sessionService.delete(M.id)
    expectKept(sDir, S)
    expectKept(docs, 'docs')

    await sessionService.delete(S)
    expect(existsSync(sDir)).toBe(false)
  })

  it("FW-11 deleting S while a markdown window is open at <S folder>/docs removes S's folder including docs; the window's delete afterwards still resolves", async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    const docs = writeSentinel(join(sDir, 'docs'), 'docs')
    const M = sessionService.create(
      { title: 'a.md', notebookPath: 'a.md' },
      { ephemeral: true, workingDirectory: docs }
    )

    await sessionService.delete(S)
    expect(existsSync(sDir)).toBe(false)
    expect(existsSync(docs)).toBe(false)

    await expect(sessionService.delete(M.id)).resolves.toBeUndefined()
    expect(sessionRecords.findById(M.id)).toBeUndefined()
  })
})

// ─── FW-12..15：回归与边角 ─────────────────

describe('FW-12..15 regressions and corners', () => {
  it('FW-12 a plain temp session with no fork removes its own folder (with its files)', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    await sessionService.delete(S)
    expect(existsSync(sDir)).toBe(false)
  })

  it('FW-12 a temp session whose folder was never created leaves none behind after its delete', async () => {
    const S = createTemp('S')
    expect(existsSync(tempOf(S))).toBe(false)
    await sessionService.delete(S)
    expect(existsSync(tempOf(S))).toBe(false)
  })

  it('FW-12 deleting a project session, and a fork of it, leaves the project root intact', async () => {
    const S = sessionService.create({ projectId: 'p1' }, { id: 'S' }).id
    forkOf(S, 'F')
    await sessionService.delete('F')
    await sessionService.delete(S)
    expect(readFileSync(join(holder.projectRoot, 'README.md'), 'utf-8')).toBe('# project\n')
    expect(existsSync(tempOf(S))).toBe(false)
    expect(existsSync(tempOf('F'))).toBe(false)
  })

  it('FW-13 rmSync throwing does not fail the delete (the row is gone, the folder simply stays)', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    holder.rmThrowsUnder = base()

    await expect(sessionService.delete(S)).resolves.toBeUndefined()
    expect(sessionRecords.findById(S)).toBeUndefined()
    // rmSync 真的被叫到并抛了：文件夹还在
    expectKept(sDir, S)
  })

  it('FW-13 the same for the borrowed folder: deleting the last fork while rmSync throws still resolves', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    forkOf(S, 'F')
    await sessionService.delete(S)
    holder.rmThrowsUnder = base()

    await expect(sessionService.delete('F')).resolves.toBeUndefined()
    expect(sessionRecords.findById('F')).toBeUndefined()
    expectKept(sDir, S)
  })

  it('FW-14 Promise.all([delete(S), delete(F)]) → both rows gone and the folder removed', async () => {
    const S = createTemp('S')
    const sDir = seedSentinel(S)
    forkOf(S, 'F')

    await Promise.all([sessionService.delete(S), sessionService.delete('F')])

    expect(sessionRecords.findById(S)).toBeUndefined()
    expect(sessionRecords.findById('F')).toBeUndefined()
    expect(existsSync(sDir)).toBe(false)
    expect(existsSync(tempOf('F'))).toBe(false)
  })

  // delete 在删行之前经 sessionRecords.pickSettings 读 workingDirectory，而 sessionDao.pickSettings 用
  // `settings -> '$.key'`，对坏 JSON 抛 "malformed JSON" —— delete 接住它、当没借用什么，照样删完。
  it('FW-15 a row whose settings JSON is corrupt can still be deleted', async () => {
    insertRaw('R', { settings: {} as SessionSettings })
    ;(holder.db as DatabaseSync)
      .prepare('UPDATE sessions SET settings = ? WHERE id = ?')
      .run('{bad', 'R')

    await sessionService.delete('R')
    expect(sessionRecords.findById('R')).toBeUndefined()
  })
})

// ─── FW-16：临时会话的子会话共用父会话的临时工作区 ─────────────────

describe("FW-16 a temp session's sub-session shares the parent's temp workspace", () => {
  it('FW-16 create → settings.workingDirectory = getById(P).workingDirectory; getById(C) the same; the folder exists even if P never asked; no temp_workspace/<C>', () => {
    const P = createTemp('P')
    expect(existsSync(tempOf(P))).toBe(false)
    const C = createTemp('C', { parentId: P })

    expect(sessionRecords.findById(C)!.settings.workingDirectory).toBe(tempOf(P))
    expect(sessionService.getById(P)!.workingDirectory).toBe(tempOf(P))
    expect(sessionService.getById(C)!.workingDirectory).toBe(tempOf(P))
    expect(existsSync(tempOf(P))).toBe(true)
    expect(existsSync(tempOf(C))).toBe(false)
  })

  it("FW-16 the child's permission table derives its working-directory row from the shared folder", () => {
    const P = createTemp('P')
    const C = createTemp('C', { parentId: P })
    const row = sessionAcl.entries(C).find((e) => e.source === 'workdir')!
    expect(row.target).toBe(tempOf(P))
    expect(row.access).toBe('write')
  })

  it('FW-16 deleting the parent (cascading the child) removes the folder with what the child wrote', async () => {
    const P = createTemp('P')
    const pDir = seedSentinel(P)
    const C = createTemp('C', { parentId: P })
    writeFileSync(join(sessionService.getById(C)!.workingDirectory as string, 'child.txt'), C)
    expect(readFileSync(join(pDir, 'child.txt'), 'utf-8')).toBe(C)

    await sessionService.delete(P)
    expect(sessionRecords.findById(P)).toBeUndefined()
    expect(sessionRecords.findById(C)).toBeUndefined()
    expect(existsSync(pDir)).toBe(false)
    expect(existsSync(tempOf(C))).toBe(false)
  })

  it('FW-16 deleting the child alone keeps the folder; then deleting the parent removes it', async () => {
    const P = createTemp('P')
    const pDir = seedSentinel(P)
    const C = createTemp('C', { parentId: P })

    await sessionService.delete(C)
    expect(sessionRecords.findById(C)).toBeUndefined()
    expectKept(pDir, P)

    await sessionService.delete(P)
    expect(existsSync(pDir)).toBe(false)
  })

  it('FW-16 an in-memory parent: the child is in-memory too and shares the folder; deleting the parent removes it', async () => {
    const P = sessionService.create({ title: 'P' }, { id: 'P', ephemeral: true }).id
    const C = createTemp('C', { parentId: P })
    expect(sessionRecords.isEphemeral(C)).toBe(true)
    expect(sessionRecords.findById(C)!.settings.workingDirectory).toBe(tempOf(P))
    const pDir = seedSentinel(P)

    await sessionService.delete(P)
    expect(sessionRecords.findById(C)).toBeUndefined()
    expect(existsSync(pDir)).toBe(false)
    expect(existsSync(tempOf(C))).toBe(false)
  })

  it("FW-16 a project parent → no workingDirectory key and no temp_workspace/<P>; the child's folder is the project root", () => {
    const P = sessionService.create({ projectId: 'p1' }, { id: 'P' }).id
    const C = createTemp('C', { parentId: P })
    expect(sessionRecords.findById(C)!.settings).not.toHaveProperty('workingDirectory')
    expect(sessionService.getById(C)!.workingDirectory).toBe(holder.projectRoot)
    expect(existsSync(tempOf(P))).toBe(false)
    expect(existsSync(tempOf(C))).toBe(false)
  })

  it('FW-16 a parent pointer to a missing row → no workingDirectory key; the child falls back to its own temp workspace', () => {
    const C = createTemp('C', { parentId: 'ghost' })
    expect(sessionRecords.findById(C)!.settings).not.toHaveProperty('workingDirectory')
    expect(sessionService.getById(C)!.workingDirectory).toBe(tempOf(C))
    expect(existsSync(tempOf('ghost'))).toBe(false)
  })
})

// ─── BW-1..4：bot 会话引用工作项目 ─────────────────

/** 一条选了项目 `projectId` 当工作位置的 bot 会话 */
function createBot(id: string, workProject?: string): string {
  return sessionService.create({ title: id, bot: 'scout', workProject }, { id }).id
}

/** 再加一个项目（p1 之外），根目录里放一份 README 当哨兵，并刷新 projectService 快照 */
async function addProject(id: string): Promise<string> {
  const dir = join(root, `project-${id}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${id}\n`)
  holder.projects[id] = { path: dir, settings: {} }
  ;(holder.db as DatabaseSync)
    .prepare(
      "INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, '', '{}', 0, 1, 1)"
    )
    .run(id, id, dir)
  await projectService.init()
  return dir
}

describe('BW-1..4 a bot session references its work project instead of belonging to it', () => {
  it('BW-1 create({bot, workProject}) → projectId null, reference + path snapshot; getById is the project root; not a member of the project', () => {
    const B = createBot('B', 'p1')
    const stored = sessionRecords.findById(B)!
    expect(stored.projectId).toBeNull()
    expect(stored.settings.bot).toBe('scout')
    expect(stored.settings.workProject).toBe('p1')
    expect(stored.settings.workingDirectory).toBe(holder.projectRoot)
    expect(sessionService.getById(B)!.workingDirectory).toBe(holder.projectRoot)
    // 成员关系只看 projectId：按项目列会话（侧栏分组、项目删除的级联）看不见它
    expect(sessionRecords.findByProjectId('p1').map((s) => s.id)).not.toContain(B)
    // 权限表的工作目录行同样是项目根（acl/workdir 经 projectContextIdOf）
    const row = sessionAcl.entries(B).find((e) => e.source === 'workdir')!
    expect(row.target).toBe(holder.projectRoot)
    // 临时工作区从没被建出来
    expect(existsSync(tempOf(B))).toBe(false)
  })

  it('BW-1 workProject beats projectId; the old entry that only passes projectId is converted to a reference too', async () => {
    const p2 = await addProject('p2')
    const both = sessionService.create(
      { title: 'both', bot: 'scout', workProject: 'p2', projectId: 'p1' },
      { id: 'BOTH' }
    ).id
    expect(sessionRecords.findById(both)!.projectId).toBeNull()
    expect(sessionRecords.findById(both)!.settings.workProject).toBe('p2')
    expect(sessionService.getById(both)!.workingDirectory).toBe(p2)

    const legacy = sessionService.create(
      { title: 'old', bot: 'scout', projectId: 'p1' },
      { id: 'OLD' }
    ).id
    expect(sessionRecords.findById(legacy)!.projectId).toBeNull()
    expect(sessionRecords.findById(legacy)!.settings.workProject).toBe('p1')
    expect(sessionService.getById(legacy)!.workingDirectory).toBe(holder.projectRoot)
    expect(sessionRecords.findByProjectId('p1')).toEqual([])
  })

  it('BW-1 a missing project → temporary: no reference, no snapshot, its own temp workspace', () => {
    const B = createBot('B', 'nope')
    const stored = sessionRecords.findById(B)!
    expect(stored.projectId).toBeNull()
    expect(stored.settings).not.toHaveProperty('workProject')
    expect(stored.settings).not.toHaveProperty('workingDirectory')
    expect(sessionService.getById(B)!.workingDirectory).toBe(tempOf(B))
  })

  it('BW-1 a notebook bot (bot file opened as a notebook) stays a member of its carrier project', () => {
    const N = sessionService.create(
      { title: 'n', bot: 'scout', notebookPath: 'scout.md', projectId: 'p1' },
      { id: 'N' }
    ).id
    const stored = sessionRecords.findById(N)!
    expect(stored.projectId).toBe('p1')
    expect(stored.settings).not.toHaveProperty('workProject')
    expect(sessionRecords.findByProjectId('p1').map((s) => s.id)).toEqual([N])
    expect(sessionService.getById(N)!.workingDirectory).toBe(holder.projectRoot)
  })

  it('BW-2 the project row deleted → the session survives and falls back to its path snapshot', async () => {
    const B = createBot('B', 'p1')
    await projectService.delete('p1')
    expect(holder.projects.p1).toBeUndefined()

    const stored = sessionRecords.findById(B)!
    expect(stored).toBeDefined()
    expect(stored.settings.workProject).toBe('p1')
    expect(sessionService.getById(B)!.workingDirectory).toBe(holder.projectRoot)
    const row = sessionAcl.entries(B).find((e) => e.source === 'workdir')!
    expect(row.target).toBe(holder.projectRoot)
  })

  it('BW-2 the project moved (projectService.update path) → the snapshot follows; deleting the project afterwards falls back to the new path', async () => {
    const B = createBot('B', 'p1')
    const C = sessionService.create({ parentId: B }, { id: 'C' }).id
    const moved = join(root, 'moved-root')
    mkdirSync(moved, { recursive: true })

    await projectService.update('p1', { path: moved })
    expect(sessionRecords.findById(B)!.settings.workingDirectory).toBe(moved)
    expect(sessionRecords.findById(C)!.settings.workingDirectory).toBe(moved)
    expect(sessionService.getById(B)!.workingDirectory).toBe(moved)

    await projectService.delete('p1')
    expect(sessionService.getById(B)!.workingDirectory).toBe(moved)
    expect(sessionService.getById(C)!.workingDirectory).toBe(moved)
  })

  it('BW-2 a path change leaves other sessions alone: members, temp sessions and references to another project', async () => {
    const p2 = await addProject('p2')
    const member = sessionService.create({ projectId: 'p1' }, { id: 'M' }).id
    const temp = createTemp('T')
    sessionRecords.updateSettings(temp, { workingDirectory: '/elsewhere' })
    const other = createBot('O', 'p2')
    const before = {
      member: JSON.stringify(sessionRecords.findById(member)!.settings),
      temp: JSON.stringify(sessionRecords.findById(temp)!.settings),
      other: JSON.stringify(sessionRecords.findById(other)!.settings)
    }

    await projectService.update('p1', { path: join(root, 'moved-root') })

    expect(JSON.stringify(sessionRecords.findById(member)!.settings)).toBe(before.member)
    expect(JSON.stringify(sessionRecords.findById(temp)!.settings)).toBe(before.temp)
    expect(JSON.stringify(sessionRecords.findById(other)!.settings)).toBe(before.other)
    expect(sessionRecords.findById(other)!.settings.workingDirectory).toBe(p2)
  })

  it('BW-3 a sub-session and a fork copy the reference and the snapshot; neither is a member', () => {
    const B = createBot('B', 'p1')
    const C = sessionService.create({ parentId: B }, { id: 'C' }).id
    forkOf(B, 'F')

    for (const id of [C, 'F']) {
      const stored = sessionRecords.findById(id)!
      expect(stored.projectId, id).toBeNull()
      expect(stored.settings.workProject, id).toBe('p1')
      expect(stored.settings.workingDirectory, id).toBe(holder.projectRoot)
      expect(sessionService.getById(id)!.workingDirectory, id).toBe(holder.projectRoot)
      expect(existsSync(tempOf(id)), id).toBe(false)
    }
    expect(sessionRecords.findById('F')!.settings.bot).toBe('scout')
    // 子会话不带 bot（BSess-Sub），但带着工作位置
    expect(sessionRecords.findById(C)!.settings).not.toHaveProperty('bot')
    expect(sessionRecords.findByProjectId('p1')).toEqual([])
  })

  it('BW-3 after the project is deleted, a fork and a new sub-session use the snapshot', async () => {
    const B = createBot('B', 'p1')
    await projectService.delete('p1')
    forkOf(B, 'F')
    const C = sessionService.create({ parentId: B }, { id: 'C' }).id

    for (const id of ['F', C]) {
      const stored = sessionRecords.findById(id)!
      expect(stored.settings.workProject, id).toBe('p1')
      expect(stored.settings.workingDirectory, id).toBe(holder.projectRoot)
      expect(sessionService.getById(id)!.workingDirectory, id).toBe(holder.projectRoot)
    }
  })

  it("BW-3 a temp bot session's child shares the parent's temp workspace", () => {
    const T = createBot('T')
    expect(sessionRecords.findById(T)!.settings).not.toHaveProperty('workProject')
    const C = sessionService.create({ parentId: T }, { id: 'C' }).id
    const stored = sessionRecords.findById(C)!
    expect(stored.settings).not.toHaveProperty('workProject')
    expect(stored.settings.workingDirectory).toBe(tempOf(T))
    expect(sessionService.getById(C)!.workingDirectory).toBe(tempOf(T))
    expect(existsSync(tempOf(C))).toBe(false)
  })

  it('BW-4 a sentinel in the project root survives deleting the bot session, its child and its fork', async () => {
    const B = createBot('B', 'p1')
    sessionService.create({ parentId: B }, { id: 'C' })
    forkOf(B, 'F')
    writeSentinel(holder.projectRoot, 'project')

    await sessionService.delete('F')
    await sessionService.delete(B)
    expect(sessionRecords.findById('C')).toBeUndefined()
    expectKept(holder.projectRoot, 'project')
    expect(readFileSync(join(holder.projectRoot, 'README.md'), 'utf-8')).toBe('# project\n')
  })

  it('BW-4 the same once the project is deleted (the snapshot points at the old root)', async () => {
    const B = createBot('B', 'p1')
    forkOf(B, 'F')
    writeSentinel(holder.projectRoot, 'project')
    await projectService.delete('p1')

    await sessionService.delete(B)
    await sessionService.delete('F')
    expectKept(holder.projectRoot, 'project')
    expect(readFileSync(join(holder.projectRoot, 'README.md'), 'utf-8')).toBe('# project\n')
  })
})

// ─── DEL-1..5：摆给用户看的图的快照随会话删除 ─────────────────

describe('DEL-1..5 shown-image snapshots are removed with their session', () => {
  const shownBase = (): string => join(holder.userData, 'shown')
  const shownOf = (id: string): string => join(shownBase(), id)
  const SHOWN = `${'a'.repeat(64)}.png`

  /** 一条会话的快照目录里放一张图 */
  function seedShown(id: string): string {
    mkdirSync(shownOf(id), { recursive: true })
    writeFileSync(join(shownOf(id), SHOWN), id)
    return shownOf(id)
  }

  it('DEL-1 delete(S) removes shown/S; shown/T and the shown/ base survive', async () => {
    const S = createTemp('S')
    const T = createTemp('T')
    seedShown(S)
    seedShown(T)

    await sessionService.delete(S)
    expect(existsSync(shownOf(S))).toBe(false)
    expect(readFileSync(join(shownOf(T), SHOWN), 'utf-8')).toBe(T)
    expect(existsSync(shownBase())).toBe(true)
  })

  it('DEL-2 deleting a fork F leaves shown/S alone', async () => {
    const S = createTemp('S')
    forkOf(S, 'F')
    seedShown(S)
    seedShown('F')

    await sessionService.delete('F')
    expect(existsSync(shownOf('F'))).toBe(false)
    expect(readFileSync(join(shownOf(S), SHOWN), 'utf-8')).toBe(S)
  })

  it("DEL-3 deleting a parent P cascades to child C's shown/C", async () => {
    const P = createTemp('P')
    const C = createTemp('C', { parentId: P })
    seedShown(P)
    seedShown(C)

    await sessionService.delete(P)
    expect(sessionRecords.findById(C)).toBeUndefined()
    expect(existsSync(shownOf(P))).toBe(false)
    expect(existsSync(shownOf(C))).toBe(false)
  })

  it('DEL-4 an ephemeral session’s shown/<id> is removed on delete', async () => {
    const E = sessionService.create({ title: 'E' }, { id: 'E', ephemeral: true }).id
    expect(sessionRecords.isEphemeral(E)).toBe(true)
    seedShown(E)

    await sessionService.delete(E)
    expect(existsSync(shownOf(E))).toBe(false)
  })

  it('DEL-5 rmSync throwing under shown/ → delete still resolves, the row is gone, the sandbox cleanup still runs', async () => {
    const S = createTemp('S')
    const dir = seedShown(S)
    vi.mocked(cleanupSandboxSession).mockClear()
    holder.rmThrowsUnder = shownBase()

    await expect(sessionService.delete(S)).resolves.toBeUndefined()
    expect(sessionRecords.findById(S)).toBeUndefined()
    // rmSync 真的被叫到并抛了：快照目录还在
    expect(readFileSync(join(dir, SHOWN), 'utf-8')).toBe(S)
    expect(vi.mocked(cleanupSandboxSession)).toHaveBeenCalledWith(S)
  })
})

// ─── FT-7..12：fork 借用的会话临时目录 ─────────────────

describe('FT-7..12 the session temp folder a fork borrows (tempDirOwner)', () => {
  const cleaned = (): string[] => vi.mocked(cleanupSandboxSession).mock.calls.map(([id]) => id)

  beforeEach(() => {
    vi.mocked(cleanupSandboxSession).mockClear()
  })

  it('FT-7 (C7) deleting S while its fork F exists keeps S’s temp folder; FT-8 (C8) then deleting F removes it', async () => {
    const S = insertRaw('S', { projectId: 'p1' })
    forkOf(S, 'F')
    expect(sessionRecords.findById('F')!.settings.tempDirOwner).toBe(S)

    await sessionService.delete(S)
    expect(cleaned()).not.toContain(S)

    await sessionService.delete('F')
    expect(cleaned()).toContain(S)
    expect(cleaned().filter((id) => id === S)).toHaveLength(1)
  })

  it('FT-9 (C9) S + F1 + F2 (F2 a fork of F1, owner still S): deleting F1 and F2 keeps S’s folder; deleting S last removes it', async () => {
    const S = insertRaw('S', { projectId: 'p1' })
    forkOf(S, 'F1')
    forkOf('F1', 'F2')
    expect(sessionRecords.findById('F2')!.settings.tempDirOwner).toBe(S)

    await sessionService.delete('F1')
    expect(cleaned()).not.toContain(S)
    await sessionService.delete('F2')
    expect(cleaned()).not.toContain(S)
    await sessionService.delete(S)
    expect(cleaned()).toEqual(expect.arrayContaining([S]))
    expect(cleaned().filter((id) => id === S)).toHaveLength(1)
  })

  it('FT-9 (C9) the other order: S first, then F1 — still kept while F2 uses it; F2 last removes it', async () => {
    const S = insertRaw('S', { projectId: 'p1' })
    forkOf(S, 'F1')
    forkOf('F1', 'F2')
    await sessionService.delete(S)
    await sessionService.delete('F1')
    expect(cleaned()).not.toContain(S)
    await sessionService.delete('F2')
    expect(cleaned()).toContain(S)
  })

  it('FT-10 (C10) a session without forks removes its own temp folder', async () => {
    const S = insertRaw('S', { projectId: 'p1' })
    await sessionService.delete(S)
    expect(cleaned()).toEqual([S])
  })

  it('FT-11 (C11) a row whose settings JSON is corrupt: the delete completes and its own temp folder is removed', async () => {
    insertRaw('R', { settings: {} as SessionSettings })
    ;(holder.db as DatabaseSync)
      .prepare('UPDATE sessions SET settings = ? WHERE id = ?')
      .run('{bad', 'R')
    await sessionService.delete('R')
    expect(sessionRecords.findById('R')).toBeUndefined()
    expect(cleaned()).toContain('R')
  })

  it.each(['source first', 'fork first'] as const)(
    'FT-12 (C12) a temp session and its fork, %s: the temp workspace and the temp folder each go only with their last user',
    async (order) => {
      const S = createTemp('S')
      const sDir = seedSentinel(S)
      forkOf(S, 'F')
      const [first, second] = order === 'source first' ? [S, 'F'] : ['F', S]

      await sessionService.delete(first)
      expectKept(sDir, S)
      expect(cleaned()).not.toContain(S)

      await sessionService.delete(second)
      expect(existsSync(sDir)).toBe(false)
      expect(cleaned()).toContain(S)
      expect(existsSync(tempOf('F'))).toBe(false)
    }
  )
})

// ─── ST-1..7：子会话借父会话的临时目录 ─────────────────

describe('ST-1..7 a sub-session borrows its parent’s session temp folder (tempDirOwner)', () => {
  const cleaned = (): string[] => vi.mocked(cleanupSandboxSession).mock.calls.map(([id]) => id)
  const ownerOf = (id: string): string | undefined =>
    sessionRecords.findById(id)!.settings.tempDirOwner

  beforeEach(() => {
    vi.mocked(cleanupSandboxSession).mockClear()
  })

  it('ST-1 the child of a project session and the child of a temp session both point at their parent', () => {
    const P = insertRaw('P', { projectId: 'p1' })
    createTemp('C', { parentId: P })
    expect(ownerOf('C')).toBe(P)

    const T = createTemp('T')
    createTemp('D', { parentId: T })
    expect(ownerOf('D')).toBe(T)
    // 根会话自己不借
    expect(ownerOf(T)).toBeUndefined()
  })

  it('ST-2 a grandchild, the child of a fork and the fork of a child all point at the first owner', () => {
    const P = insertRaw('P', { projectId: 'p1' })
    createTemp('C', { parentId: P })
    createTemp('G', { parentId: 'C' })
    expect(ownerOf('G')).toBe(P)

    forkOf('C', 'CF')
    expect(ownerOf('CF')).toBe(P)

    const S = insertRaw('S', { projectId: 'p1' })
    forkOf(S, 'F')
    createTemp('FC', { parentId: 'F' })
    expect(ownerOf('FC')).toBe(S)
  })

  it('ST-3 a parent pointer to a missing row writes no key, so the child uses its own folder', () => {
    createTemp('C', { parentId: 'gone' })
    expect(sessionRecords.findById('C')!.settings).not.toHaveProperty('tempDirOwner')
  })

  it('ST-4 deleting the child alone keeps the parent’s folder; deleting the parent then removes it once', async () => {
    const P = insertRaw('P', { projectId: 'p1' })
    createTemp('C', { parentId: P })

    await sessionService.delete('C')
    expect(cleaned()).not.toContain(P)

    await sessionService.delete(P)
    expect(cleaned().filter((id) => id === P)).toHaveLength(1)
  })

  it('ST-5 deleting the parent (cascading the child and grandchild) removes the parent’s folder once', async () => {
    const P = insertRaw('P', { projectId: 'p1' })
    createTemp('C', { parentId: P })
    createTemp('G', { parentId: 'C' })

    await sessionService.delete(P)
    expect(sessionRecords.findById('C')).toBeUndefined()
    expect(sessionRecords.findById('G')).toBeUndefined()
    expect(cleaned().filter((id) => id === P)).toHaveLength(1)
  })

  it('ST-6 an in-memory parent: the in-memory child borrows its folder, the lookup sees it, and deleting the parent removes it', async () => {
    const P = insertRaw('P', {}, true)
    createTemp('C', { parentId: P })
    expect(sessionRecords.isEphemeral('C')).toBe(true)
    expect(ownerOf('C')).toBe(P)
    expect(sessionRecords.existsWithTempDirOwner(P)).toBe(true)
    expect(sessionRecords.existsWithTempDirOwner('C')).toBe(false)

    await sessionService.delete(P)
    expect(sessionRecords.findById('C')).toBeUndefined()
    expect(sessionRecords.existsWithTempDirOwner(P)).toBe(false)
    expect(cleaned()).toContain(P)
  })

  it('ST-7 a child created before the key existed keeps its own folder: deleting it removes its own, not the parent’s', async () => {
    const P = insertRaw('P', { projectId: 'p1' })
    insertRaw('OLD', { projectId: 'p1', parentId: P })

    await sessionService.delete('OLD')
    expect(cleaned()).toContain('OLD')
    expect(cleaned()).not.toContain(P)
  })
})

// ─── 项目删除：scope 守卫与迟到/移出成员（DEL-02 / DEL-03） ─────────────────

describe('project delete · desktop sessionService scope guard', () => {
  it('DEL-DESK-01 带 scope 删除非成员是 no-op；跨项目 child 不被级联；p2 与会话完全不动；无 scope 保持旧级联语义', async () => {
    await addProject('p2')
    const R1 = sessionService.create({ projectId: 'p1' }, { id: 'R1' }).id
    const C1 = sessionService.create({ parentId: R1, projectId: 'p1' }, { id: 'C1' }).id
    const R2 = sessionService.create({ projectId: 'p2' }, { id: 'R2' }).id
    // 跨项目父子关系：p1 的父会话下面挂一个 p2 成员的 child
    const X2 = sessionService.create({ parentId: R1, projectId: 'p1' }, { id: 'X2' }).id
    expect(sessionService.updateProjectId(X2, 'p2')).toBe(true)
    const p2RowBefore = structuredClone(sessionRecords.findById(R2)!)
    const x2RowBefore = structuredClone(sessionRecords.findById(X2)!)

    // 带 scope 删除非成员：彻底 no-op
    await sessionService.delete(R2, { projectId: 'p1' })
    await sessionService.delete(X2, { projectId: 'p1' })
    expect(sessionRecords.findById(R2)).toEqual(p2RowBefore)
    expect(sessionRecords.findById(X2)).toEqual(x2RowBefore)

    // 带 scope 删除 p1 根：只级联同项目的孩子
    await sessionService.delete(R1, { projectId: 'p1' })
    expect(sessionRecords.findById(R1)).toBeUndefined()
    expect(sessionRecords.findById(C1)).toBeUndefined()
    expect(sessionRecords.findById(X2)).toEqual(x2RowBefore)
    expect(sessionRecords.findById(R2)).toEqual(p2RowBefore)

    // 无 scope 删除回归：普通会话删除仍级联子会话
    const T = createTemp('T')
    const TC = createTemp('TC', { parentId: T })
    await sessionService.delete(T)
    expect(sessionRecords.findById(T)).toBeUndefined()
    expect(sessionRecords.findById(TC)).toBeUndefined()
  })

  it('DEL-DESK-02 删除当前成员期间移出被准入拒绝：MOVED 仍是 p1 成员并随项目清理；p2 与非成员保留；恰一次 project.changed', async () => {
    await addProject('p2')
    const GONE = sessionService.create({ projectId: 'p1' }, { id: 'GONE' }).id
    const MOVED = sessionService.create({ projectId: 'p1' }, { id: 'MOVED' }).id
    const P2 = sessionService.create({ projectId: 'p2' }, { id: 'P2' }).id
    // 成员列表按 lastActiveAt DESC 排序：锁定 GONE 先被清理，MOVED 才会在挂起时尝试移出
    ;(holder.db as DatabaseSync)
      .prepare('UPDATE sessions SET lastActiveAt = ? WHERE id = ?')
      .run(2000, GONE)
    ;(holder.db as DatabaseSync)
      .prepare('UPDATE sessions SET lastActiveAt = ? WHERE id = ?')
      .run(1000, MOVED)
    expect(sessionRecords.findByProjectId('p1').map((session) => session.id)).toEqual([GONE, MOVED])
    const events: string[] = []
    const off = appEventBus.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    // 清理挂起时尝试把 MOVED 移出/移入 p2：均被准入拒绝，MOVED 仍在 p1
    let moved = false
    sessionService.onDeleting((id) => {
      if (id === GONE && !moved) {
        moved = true
        expect(sessionService.updateProjectId(MOVED, null)).toBe(false)
        expect(sessionService.updateProjectId(MOVED, 'p2')).toBe(false)
        expect(sessionRecords.findById(MOVED)!.projectId).toBe('p1')
        // 无关会话写不被阻断
        sessionService.updateTitle(P2, 'P2 renamed')
        sessionService.updateKnowledgeBases(P2, ['kb'])
        createTemp('TEMP-DURING')
      }
    })
    try {
      await projectService.delete('p1')
      expect(moved).toBe(true)
      expect(sessionRecords.findById(GONE)).toBeUndefined()
      // MOVED 未被移出：随项目清理一起删除（不得出现 p1 已删而 MOVED 存活/已移出）
      expect(sessionRecords.findById(MOVED)).toBeUndefined()
      expect(sessionRecords.findById(P2)).toEqual(
        expect.objectContaining({ id: P2, projectId: 'p2', title: 'P2 renamed' })
      )
      expect(sessionRecords.findById('TEMP-DURING')).toBeDefined()
      expect(holder.projects.p1).toBeUndefined()
      expect(holder.projects.p2).toBeDefined()
      expect(events).toEqual(['project.changed'])
    } finally {
      off()
    }
  })

  it('DEL-DESK-03 清理挂起时新建成员被准入拒绝（不落 LATE）；项目删除且恰一次事件', async () => {
    await addProject('p2')
    const R1 = sessionService.create({ projectId: 'p1' }, { id: 'R1' }).id
    const events: string[] = []
    const off = appEventBus.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    let createError: unknown
    let late: string | undefined
    sessionService.onDeleting((id) => {
      if (id === R1 && !late) {
        try {
          late = sessionService.create({ title: 'late', projectId: 'p1' }, { id: 'LATE' }).id
        } catch (error) {
          createError = error
        }
        expect(sessionRecords.findById('LATE')).toBeUndefined()
      }
    })
    try {
      await projectService.delete('p1')
      expect(late).toBeUndefined()
      expect(createError).toBeInstanceOf(ProjectMembershipBlockedError)
      expect(sessionRecords.findById(R1)).toBeUndefined()
      expect(sessionRecords.findById('LATE')).toBeUndefined()
      expect(holder.projects.p1).toBeUndefined()
      expect(holder.projects.p2).toBeDefined()
      expect(events).toEqual(['project.changed'])
    } finally {
      off()
    }
  })

  it('ADM-DESK-01 真实 sessionService 清理当前成员 GONE 挂起：移出/移入返回 false 且行仍 p1；无关写不阻断；释放后清理完成恰一次事件', async () => {
    await addProject('p2')
    const GONE = sessionService.create({ projectId: 'p1' }, { id: 'GONE' }).id
    const P2 = sessionService.create({ projectId: 'p2' }, { id: 'P2' }).id
    const TEMP = createTemp('TEMP')
    const events: string[] = []
    const off = appEventBus.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    const deleteGate = gate()
    fakeHost.deleteGate = deleteGate
    const deleting = projectService.delete('p1')
    try {
      await vi.waitFor(() => expect(fakeHost.callsOf('delete')).toContain(GONE))
      expect(sessionRecords.findById(GONE)).toBeDefined()
      expect(sessionRecords.findById(GONE)!.projectId).toBe('p1')
      expect(sessionService.updateProjectId(GONE, null)).toBe(false)
      expect(sessionService.updateProjectId(GONE, 'p2')).toBe(false)
      expect(sessionRecords.findById(GONE)!.projectId).toBe('p1')
      // 对 p2 成员与无项目临时会话的改名/设置/创建不被阻断
      sessionService.updateTitle(P2, 'P2 renamed')
      sessionService.updateKnowledgeBases(P2, ['kb'])
      sessionService.updateTitle(TEMP, 'TEMP renamed')
      const P2NEW = sessionService.create({ projectId: 'p2' }, { id: 'P2NEW' }).id
      const TEMPNEW = createTemp('TEMPNEW')
      expect(sessionRecords.findById(P2)).toMatchObject({ title: 'P2 renamed' })
      expect(sessionRecords.findById(P2NEW)).toMatchObject({ id: 'P2NEW', projectId: 'p2' })
      expect(sessionRecords.findById(TEMPNEW)).toMatchObject({ id: 'TEMPNEW', projectId: null })
      expect(holder.projects.p1).toBeDefined()
      expect(events).toEqual([])

      deleteGate.release()
      await deleting
      expect(sessionRecords.findById(GONE)).toBeUndefined()
      expect(sessionRecords.findById(P2)).toBeDefined()
      expect(sessionRecords.findById(P2NEW)).toBeDefined()
      expect(sessionRecords.findById(TEMP)).toBeDefined()
      expect(sessionRecords.findById(TEMPNEW)).toBeDefined()
      expect(holder.projects.p1).toBeUndefined()
      expect(holder.projects.p2).toBeDefined()
      expect(events).toEqual(['project.changed'])
    } finally {
      deleteGate.release()
      await deleting.catch(() => undefined)
      fakeHost.deleteGate = undefined
      off()
    }
  })

  it('ADM-DESK-02 最终提交边界迟到成员：新建/移入/派生/fork 均被拒绝且不落行；释放后项目删除恰一次事件、重载无残留', async () => {
    await addProject('p2')
    const R1 = sessionService.create({ projectId: 'p1' }, { id: 'R1' }).id
    const R2 = sessionService.create({ projectId: 'p1' }, { id: 'R2' }).id
    const P2 = sessionService.create({ projectId: 'p2' }, { id: 'P2' }).id
    const TEMP = createTemp('TEMP')
    ;(holder.db as DatabaseSync)
      .prepare('UPDATE sessions SET lastActiveAt = ? WHERE id = ?')
      .run(2000, R1)
    ;(holder.db as DatabaseSync)
      .prepare('UPDATE sessions SET lastActiveAt = ? WHERE id = ?')
      .run(1000, R2)
    expect(sessionRecords.findByProjectId('p1').map((session) => session.id)).toEqual([R1, R2])
    const staleSource = structuredClone(sessionRecords.findById(R2)!)
    const events: string[] = []
    const off = appEventBus.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    const cleanupGate = gate()
    fakeHost.deleteGate = cleanupGate
    const finalStarted = gate()
    const finalGate = gate()
    let finalGated = false
    holder.deleteHook = async (id) => {
      if (id === 'p1' && !finalGated) {
        finalGated = true
        finalStarted.release()
        await finalGate.promise
      }
    }
    // 清理挂起期间（R2 仍在库中）：forkSession 被准入拒绝且不落 fork 行/存储
    let forkResult: unknown
    let forkDuringCleanup = false
    const deleting = projectService.delete('p1')
    try {
      await vi.waitFor(() => expect(fakeHost.callsOf('delete')).toContain(R1))
      const { forkSession } = await import('../sessionFork')
      forkResult = await forkSession({ sessionId: R2 })
      forkDuringCleanup = true
      expect(forkResult).toEqual({ success: false, reason: 'failed' })
      expect(sessionRecords.findById(R2)).toBeDefined()
      expect(sessionRecords.findByProjectId('p1').map((session) => session.id)).toEqual([R1, R2])
      cleanupGate.release()
      await finalStarted.promise

      // 最终边界：清理已完成，停在项目行删除前
      expect(sessionRecords.findByProjectId('p1')).toEqual([])
      expect(() => sessionService.create({ projectId: 'p1' })).toThrow(
        ProjectMembershipBlockedError
      )
      expect(() => sessionService.create({ parentId: 'gone', projectId: 'p1' })).toThrow(
        ProjectMembershipBlockedError
      )
      expect(sessionService.updateProjectId(P2, 'p1')).toBe(false)
      expect(sessionService.updateProjectId(TEMP, 'p1')).toBe(false)
      expect(sessionRecords.findById(P2)!.projectId).toBe('p2')
      expect(sessionRecords.findById(TEMP)!.projectId).toBeNull()
      expect(() => sessionService.insertForkRow(staleSource, 'LATE-FORK')).toThrow(
        ProjectMembershipBlockedError
      )
      expect(sessionRecords.findById('LATE-FORK')).toBeUndefined()
      expect(sessionRecords.findById('LATE')).toBeUndefined()
      const p1Rows = (holder.db as DatabaseSync)
        .prepare('SELECT id FROM sessions WHERE projectId = ? ORDER BY id')
        .all('p1') as Array<{ id: string }>
      expect(p1Rows).toEqual([])
      // 无关写仍可用
      expect(sessionService.create({ projectId: 'p2' }, { id: 'P2-NEW' }).id).toBe('P2-NEW')
      sessionService.updateTitle(TEMP, 'TEMP ok')
      expect(events).toEqual([])

      finalGate.release()
      await deleting
      expect(forkDuringCleanup).toBe(true)
      expect(holder.projects.p1).toBeUndefined()
      expect(holder.projects.p2).toBeDefined()
      expect(events).toEqual(['project.changed'])
      expect(sessionRecords.findById('LATE-FORK')).toBeUndefined()
      expect(sessionRecords.findById('LATE')).toBeUndefined()
      expect(sessionRecords.findById(P2)).toBeDefined()
      expect(sessionRecords.findById('P2-NEW')).toBeDefined()
      expect(sessionRecords.findById(TEMP)).toBeDefined()

      await projectService.init()
      const lateRows = (holder.db as DatabaseSync)
        .prepare("SELECT id FROM sessions WHERE projectId = 'p1' OR id IN ('LATE', 'LATE-FORK')")
        .all() as Array<{ id: string }>
      expect(lateRows).toEqual([])
      expect(projectService.getById('p1')).toBeUndefined()
    } finally {
      cleanupGate.release()
      finalGate.release()
      await deleting.catch(() => undefined)
      fakeHost.deleteGate = undefined
      holder.deleteHook = undefined
      off()
    }
  })

  it('DEL-DESK-04 bot 仅引用 workProject 不是成员：项目删除后 bot 存活并使用已提交路径快照', async () => {
    const B = createBot('B', 'p1')
    const child = sessionService.create({ parentId: B }, { id: 'BC' }).id
    await projectService.delete('p1')
    expect(holder.projects.p1).toBeUndefined()
    expect(sessionRecords.findById(B)).toBeDefined()
    expect(sessionRecords.findById(child)).toBeDefined()
    expect(sessionService.getById(B)!.workingDirectory).toBe(holder.projectRoot)
    expect(sessionService.getById(child)!.workingDirectory).toBe(holder.projectRoot)
  })

  it('ADM-DESK-03 删除后旧 id 写点全覆盖：create/派生/fork/updateProjectId 全拒绝且不落行；init 后仍拒绝', async () => {
    await addProject('p2')
    const NORMAL = sessionService.create({ projectId: 'p2' }, { id: 'NORMAL' }).id
    const TEMP = createTemp('TEMP')
    await projectService.delete('p1')
    expect(holder.projects.p1).toBeUndefined()

    const orphanParent = insertRaw('ORPHAN-PARENT', { projectId: 'p1' })
    const orphanSource = insertRaw('ORPHAN-SOURCE', { projectId: 'p1' })
    const orphanForkSource = sessionRecords.findById(orphanSource)!
    const beforeIds = (
      (holder.db as DatabaseSync).prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{
        id: string
      }>
    ).map((row) => row.id)

    expect(() => sessionService.create({ projectId: 'p1' })).toThrow(ProjectMembershipBlockedError)
    expect(() => sessionService.create({ parentId: orphanParent, projectId: 'p1' })).toThrow(
      ProjectMembershipBlockedError
    )
    expect(() => sessionService.insertForkRow(orphanForkSource, 'ORPHAN-FORK')).toThrow(
      ProjectMembershipBlockedError
    )
    expect(sessionService.updateProjectId(NORMAL, 'p1')).toBe(false)
    expect(sessionService.updateProjectId(TEMP, 'p1')).toBe(false)
    expect(sessionRecords.findById(NORMAL)!.projectId).toBe('p2')
    expect(sessionRecords.findById(TEMP)!.projectId).toBeNull()
    expect(sessionRecords.findById('ORPHAN-FORK')).toBeUndefined()
    expect(
      (
        (holder.db as DatabaseSync).prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{
          id: string
        }>
      ).map((row) => row.id)
    ).toEqual(beforeIds)

    // 删除后 init（重新读库快照）与重建服务快照仍拒绝
    await projectService.init()
    expect(() => sessionService.create({ projectId: 'p1' })).toThrow(ProjectMembershipBlockedError)
    expect(sessionService.updateProjectId(TEMP, 'p1')).toBe(false)
  })

  it('ADM-DESK-04 legacy 孤儿可迁出修复；删除中来源 p1 拒绝迁出；无关写正常', async () => {
    await addProject('p2')
    const orphanNull = insertRaw('ORPHAN-NULL', { projectId: 'gone' })
    const orphanP2 = insertRaw('ORPHAN-P2', { projectId: 'gone' })
    const GONE = sessionService.create({ projectId: 'p1' }, { id: 'GONE' }).id
    const P2 = sessionService.create({ projectId: 'p2' }, { id: 'P2' }).id
    const TEMP = createTemp('TEMP')

    expect(sessionService.updateProjectId(orphanNull, null)).toBe(true)
    expect(sessionRecords.findById(orphanNull)!.projectId).toBeNull()
    expect(sessionService.updateProjectId(orphanP2, 'p2')).toBe(true)
    expect(sessionRecords.findById(orphanP2)!.projectId).toBe('p2')

    const deleteGate = gate()
    fakeHost.deleteGate = deleteGate
    const deleting = projectService.delete('p1')
    try {
      await vi.waitFor(() => expect(fakeHost.callsOf('delete')).toContain(GONE))
      expect(sessionService.updateProjectId(GONE, null)).toBe(false)
      expect(sessionService.updateProjectId(GONE, 'p2')).toBe(false)
      expect(sessionRecords.findById(GONE)!.projectId).toBe('p1')
      // 无关项目/临时会话创建、改名、知识库设置正常
      const P2NEW = sessionService.create({ projectId: 'p2' }, { id: 'P2NEW' }).id
      const TEMPNEW = createTemp('TEMPNEW')
      sessionService.updateTitle(P2, 'P2 renamed')
      sessionService.updateKnowledgeBases(P2, ['kb'])
      expect(sessionRecords.findById(P2)).toMatchObject({
        id: P2,
        projectId: 'p2',
        title: 'P2 renamed'
      })
      expect(sessionRecords.findById(P2NEW)!.projectId).toBe('p2')
      expect(sessionRecords.findById(TEMPNEW)!.projectId).toBeNull()
      expect(sessionRecords.findById(TEMP)).toBeDefined()
      deleteGate.release()
      await deleting
      expect(sessionRecords.findById(GONE)).toBeUndefined()
    } finally {
      deleteGate.release()
      await deleting.catch(() => undefined)
      fakeHost.deleteGate = undefined
    }
  })

  it('ADM-DESK-05 隐藏载体公开创建需 ensure 行；bot workProject 指向缺失/旧项目不抛成员准入错误', async () => {
    const hidden = KNOWLEDGE_PROJECT_ID
    expect(() => sessionService.create({ projectId: hidden }, { id: 'HIDDEN-NO-ROW' })).toThrow(
      ProjectMembershipBlockedError
    )
    expect(sessionRecords.findById('HIDDEN-NO-ROW')).toBeUndefined()

    await projectService.ensureProject({ id: hidden, path: '/kb' })
    const member = sessionService.create({ projectId: hidden }, { id: 'HIDDEN-MEMBER' }).id
    expect(sessionRecords.findById(member)!.projectId).toBe(hidden)
    expect(sessionRecords.findByProjectId(hidden).map((row) => row.id)).toContain(member)

    const B = sessionService.create(
      { title: 'B', bot: 'scout', workProject: 'missing-project' },
      { id: 'BOT-MISSING' }
    ).id
    expect(sessionRecords.findById(B)!.projectId).toBeNull()
    expect(sessionRecords.findById(B)!.settings).not.toHaveProperty('workProject')

    await projectService.delete('p1')
    const afterDelete = sessionService.create(
      { title: 'B2', bot: 'scout', workProject: 'p1' },
      { id: 'BOT-OLD' }
    ).id
    expect(sessionRecords.findById(afterDelete)!.projectId).toBeNull()
    expect(sessionRecords.findById(afterDelete)).toBeDefined()
  })

  it('ADM-DESK-06 公开 updateProjectId 到无行 hidden/形似 id 拒绝；ensure 后通过；bot/临时不受影响', async () => {
    const TEMP = createTemp('TEMP')
    expect(sessionService.updateProjectId(TEMP, KNOWLEDGE_PROJECT_ID)).toBe(false)
    expect(sessionService.updateProjectId(TEMP, '__knowledge__fake')).toBe(false)
    expect(sessionService.updateProjectId(TEMP, REGISTRY_NOTE_PROJECT_IDS.bot)).toBe(false)
    expect(sessionRecords.findById(TEMP)!.projectId).toBeNull()

    await projectService.ensureProject({ id: REGISTRY_NOTE_PROJECT_IDS.bot, path: '/bots' })
    expect(sessionService.updateProjectId(TEMP, REGISTRY_NOTE_PROJECT_IDS.bot)).toBe(true)
    expect(sessionRecords.findById(TEMP)!.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.bot)

    const bot = createBot('BOT-OK', 'p1')
    expect(sessionService.updateProjectId(bot, KNOWLEDGE_PROJECT_ID)).toBe(false)
    expect(sessionRecords.findById(bot)!.projectId).toBeNull()
  })
})

describe('desktop admission fail-closed · 未 ready 与空目标（ADM-DESK-07）', () => {
  it('ADM-DESK-07 无关 project.update 后 refresh 失败使 ProjectService 不 ready：updateProject 到旧目标失败不落盘；create 空/空白 projectId 拒绝且无行', async () => {
    await addProject('p2')
    const S = sessionService.create({ projectId: 'p2' }, { id: 'S' }).id
    const rowBefore = structuredClone(sessionRecords.findById(S)!)

    holder.findAllFailOnce = true
    await expect(projectService.update('p2', { name: 'P2 renamed' })).rejects.toThrow(
      'project snapshot refresh failed'
    )

    expect(sessionService.updateProjectId(S, 'p1')).toBe(false)
    expect(sessionRecords.findById(S)).toEqual(rowBefore)
    expect(sessionRecords.findById(S)!.projectId).toBe('p2')

    expect(() => sessionService.create({ title: 'EMPTY-ID', projectId: '' })).toThrow(
      ProjectMembershipBlockedError
    )
    expect(() => sessionService.create({ title: 'BLANK-ID', projectId: '   ' })).toThrow(
      ProjectMembershipBlockedError
    )
    expect(sessionRecords.findById('EMPTY-ID')).toBeUndefined()
    const rows = (holder.db as DatabaseSync)
      .prepare("SELECT id FROM sessions WHERE id IN ('EMPTY-ID', 'BLANK-ID')")
      .all() as Array<{ id: string }>
    expect(rows).toEqual([])
  })
})

describe('desktop project port · bot 快照单事务原子更新', () => {
  it('A 的 UPDATE 被 trigger 拒绝时整批事务回滚（B 也保持原值 / 缺键仍缺键），端口抛原始错误；项目保持旧路径 0 事件；撤掉 trigger 后成功时同日志全部更新为新路径', async () => {
    const B1 = insertRaw('BOT-OLD', {
      projectId: null,
      lastActiveAt: 3000,
      settings: {
        enabledTools: [],
        bot: 'scout',
        workProject: 'p1',
        workingDirectory: '/old-bot'
      }
    })
    const B2 = insertRaw('BOT-NOKEY', {
      projectId: null,
      lastActiveAt: 2000,
      settings: { enabledTools: [], bot: 'scout', workProject: 'p1' }
    })
    const A = insertRaw('BOT-FAIL', {
      projectId: null,
      lastActiveAt: 1000,
      settings: {
        enabledTools: [],
        bot: 'scout',
        workProject: 'p1',
        workingDirectory: '/old-a'
      }
    })
    const beforeB1 = sessionService.getById(B1)!
    expect(beforeB1.settings.workingDirectory).toBe('/old-bot')
    expect(beforeB1.workingDirectory).toBe(holder.projectRoot)
    const beforeB2 = sessionService.getById(B2)!
    expect(beforeB2.settings).not.toHaveProperty('workingDirectory')
    expect(beforeB2.workingDirectory).toBe(holder.projectRoot)

    const events: string[] = []
    const off = appEventBus.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    ;(holder.db as DatabaseSync).exec(`CREATE TRIGGER block_bot_fail BEFORE UPDATE ON sessions
      WHEN NEW.id = 'BOT-FAIL' AND json_extract(NEW.settings, '$.workingDirectory') = '/new-root'
      BEGIN SELECT RAISE(ABORT, 'settings blocked'); END`)
    try {
      await expect(projectService.update('p1', { path: '/new-root' })).rejects.toThrow(
        'settings blocked'
      )
      expect(holder.projects.p1?.path).toBe(holder.projectRoot)
      expect(projectService.getById('p1')?.path).toBe(holder.projectRoot)
      expect(events).toEqual([])

      // 单事务回滚：B1 恢复原值、B2 保持缺键、A 保持原值，无部分 '/new-root' 残留
      const afterB1 = sessionService.getById(B1)!
      expect(afterB1.settings.workingDirectory).toBe('/old-bot')
      expect(afterB1.workingDirectory).toBe(holder.projectRoot)
      const afterB2 = sessionService.getById(B2)!
      expect(afterB2.settings).not.toHaveProperty('workingDirectory')
      expect(afterB2.workingDirectory).toBe(holder.projectRoot)
      expect(sessionService.getById(A)!.settings.workingDirectory).toBe('/old-a')
      const rowsAfterFailure = (holder.db as DatabaseSync)
        .prepare(
          "SELECT id, json_extract(settings, '$.workingDirectory') AS wd FROM sessions WHERE id IN ('BOT-OLD', 'BOT-NOKEY', 'BOT-FAIL') ORDER BY id"
        )
        .all() as Array<{ id: string; wd: string | null }>
      expect(rowsAfterFailure).toEqual([
        { id: 'BOT-FAIL', wd: '/old-a' },
        { id: 'BOT-NOKEY', wd: null },
        { id: 'BOT-OLD', wd: '/old-bot' }
      ])

      // 撤掉注入后成功：两个目标（含原先缺键的 bot）同时更新为候选路径，项目与公开 SessionInfo 两处都新
      ;(holder.db as DatabaseSync).exec('DROP TRIGGER block_bot_fail')
      const result = await projectService.update('p1', { path: '/new-root' })
      expect(result).toMatchObject({ success: true, changed: true })
      expect(projectService.getById('p1')?.path).toBe('/new-root')
      expect(events).toEqual(['project.changed'])
      for (const id of [B1, B2, A]) {
        const info = sessionService.getById(id)!
        expect(info.settings.workingDirectory, id).toBe('/new-root')
        expect(info.workingDirectory, id).toBe('/new-root')
      }
      const rowsAfterSuccess = (holder.db as DatabaseSync)
        .prepare(
          "SELECT id, json_extract(settings, '$.workingDirectory') AS wd FROM sessions WHERE id IN ('BOT-OLD', 'BOT-NOKEY', 'BOT-FAIL') ORDER BY id"
        )
        .all() as Array<{ id: string; wd: string | null }>
      expect(rowsAfterSuccess).toEqual([
        { id: 'BOT-FAIL', wd: '/new-root' },
        { id: 'BOT-NOKEY', wd: '/new-root' },
        { id: 'BOT-OLD', wd: '/new-root' }
      ])
    } finally {
      off()
    }
  })
})
