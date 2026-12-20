import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KNOWLEDGE_PROJECT_ID, KNOWLEDGE_USER_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import {
  CURRENT_SESSION_STORAGE_KIND,
  HARNESS_V3_JSONL
} from '@shuvix/chat-protocol/sessionStorageKind'
import {
  ProjectMembershipBlockedError,
  SessionCatalogDao,
  SessionCatalogService,
  type SessionCatalogPorts,
  type SessionCatalogRepository,
  type SessionSettings
} from '../index'

class TestSqliteDatabase implements SqliteDatabase {
  readonly statements: string[] = []

  constructor(public readonly db: Database.Database) {}

  private record(sql: string): void {
    this.statements.push(sql)
  }

  async exec(sql: string): Promise<void> {
    this.record(sql)
    this.db.exec(sql)
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.record(sql)
    this.db.prepare(sql).run(...params)
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.record(sql)
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.record(sql)
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.record(sql)
    return this.db.prepare(sql).all(...params) as T[]
  }

  async close(): Promise<void> {
    if (this.db.open) this.db.close()
  }

  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.record('BEGIN IMMEDIATE')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as SqliteExecutor)
      this.record('COMMIT')
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.record('ROLLBACK')
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

const SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  systemPrompt TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}',
  archivedAt INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  projectId TEXT DEFAULT NULL,
  parentId TEXT DEFAULT NULL,
  storageKind TEXT NOT NULL DEFAULT 'harness-v3-jsonl',
  settings TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  lastActiveAt INTEGER NOT NULL
);`

interface DbRig {
  raw: Database.Database
  sql: TestSqliteDatabase
  dao: SessionCatalogDao
}

let rig: DbRig

function openRig(): DbRig {
  const raw = new Database(':memory:')
  raw.exec(SCHEMA)
  const sql = new TestSqliteDatabase(raw)
  return { raw, sql, dao: new SessionCatalogDao(sql) }
}

function insertProject(id = 'p1'): void {
  rig.raw
    .prepare(
      'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
}

function insertRawSession(
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    storageKind?: string
    settings?: string
    createdAt?: number
    updatedAt?: number
    lastActiveAt?: number
  } = {}
): void {
  rig.raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      `title ${id}`,
      over.projectId ?? null,
      over.parentId ?? null,
      over.storageKind ?? 'harness-v3-jsonl',
      over.settings ?? '{}',
      over.createdAt ?? 100,
      over.updatedAt ?? 200,
      over.lastActiveAt ?? 300
    )
}

function makeService(
  portOverrides: Partial<SessionCatalogPorts> = {},
  repository: SessionCatalogRepository = rig.dao
): {
  service: SessionCatalogService
  onChanged: ReturnType<typeof vi.fn>
  clock: { now: number }
  ports: SessionCatalogPorts
} {
  const clock = { now: 1_000 }
  const onChanged = vi.fn()
  const ports: SessionCatalogPorts = {
    now: () => clock.now,
    onChanged,
    ...portOverrides
  }
  return { service: new SessionCatalogService(repository, ports), onChanged, clock, ports }
}

beforeEach(() => {
  rig = openRig()
})

afterEach(() => {
  if (rig.raw.open) rig.raw.close()
})

describe('SESS-CAT-01 shared create defaults', () => {
  it('title 缺省/null → defaultTitle、显式空串保留；projectId/parentId null；settings 深拷贝；storageKind 缺省 CURRENT/显式保留；三时间同刻；成功一次 onChanged', async () => {
    insertProject('p1')
    const { service, onChanged } = makeService()
    const inputSettings: SessionSettings = {
      enabledTools: ['mcp:alpha'],
      knowledgeBases: ['kb'],
      model: { provider: 'faux', modelId: 'm1' }
    }

    const first = await service.createSession({
      id: 's1',
      defaultTitle: 'Default Title',
      settings: inputSettings,
      now: 1234
    })
    expect(first).toMatchObject({
      id: 's1',
      title: 'Default Title',
      projectId: null,
      parentId: null,
      storageKind: CURRENT_SESSION_STORAGE_KIND,
      settings: inputSettings,
      createdAt: 1234,
      updatedAt: 1234,
      lastActiveAt: 1234
    })
    // settings 深拷贝：调用方改入参不影响已存/返回值
    inputSettings.enabledTools!.push('mutated')
    inputSettings.model!.modelId = 'mutated'
    expect((await rig.dao.findById('s1'))?.settings).toEqual({
      enabledTools: ['mcp:alpha'],
      knowledgeBases: ['kb'],
      model: { provider: 'faux', modelId: 'm1' }
    })
    expect(first.settings.enabledTools).toEqual(['mcp:alpha'])
    expect(onChanged).toHaveBeenCalledTimes(1)

    const nullTitle = await service.createSession({
      id: 's2',
      title: null,
      defaultTitle: 'From Null'
    })
    expect(nullTitle.title).toBe('From Null')
    const emptyTitle = await service.createSession({
      id: 's3',
      title: '',
      defaultTitle: 'From Empty'
    })
    expect(emptyTitle.title).toBe('')
    const explicitKind = await service.createSession({
      id: 's4',
      defaultTitle: 'Explicit',
      projectId: 'p1',
      parentId: 'root',
      storageKind: HARNESS_V3_JSONL,
      now: 2222
    })
    expect(explicitKind).toMatchObject({
      projectId: 'p1',
      parentId: 'root',
      storageKind: HARNESS_V3_JSONL,
      createdAt: 2222,
      updatedAt: 2222,
      lastActiveAt: 2222
    })
    expect(rig.raw.prepare('SELECT storageKind FROM sessions WHERE id = ?').get('s4')).toEqual({
      storageKind: HARNESS_V3_JSONL
    })
    expect(onChanged).toHaveBeenCalledTimes(4)
  })
})

describe('SESS-CAT-02 shared settings patch', () => {
  it('undefined 跳过、空 patch 不 bump/不事件、整值替换、null/类型往返、缺失 id false、深拷贝', async () => {
    insertRawSession('s1', {
      settings: JSON.stringify({
        enabledTools: ['mcp:old'],
        knowledgeBases: ['old'],
        model: { provider: 'faux', modelId: 'old' }
      }),
      updatedAt: 200,
      lastActiveAt: 300
    })
    const { service, onChanged, clock } = makeService()

    // undefined 跳过 + 其余键 patch
    clock.now = 500
    const mutatingArray = ['mcp:new']
    const mutatingObject = { provider: 'faux', modelId: 'new' }
    await expect(
      service.updateSettings('s1', {
        enabledTools: mutatingArray,
        knowledgeBases: undefined,
        model: mutatingObject
      })
    ).resolves.toBe(true)
    mutatingArray.push('leak')
    mutatingObject.modelId = 'leak'
    const afterPatch = await rig.dao.findById('s1')
    expect(afterPatch).toMatchObject({
      updatedAt: 500,
      lastActiveAt: 300,
      settings: {
        enabledTools: ['mcp:new'],
        knowledgeBases: ['old'],
        model: { provider: 'faux', modelId: 'new' }
      }
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 空 patch / 全部 undefined：不 bump、不事件
    onChanged.mockClear()
    await expect(service.updateSettings('s1', {})).resolves.toBe(false)
    await expect(
      service.updateSettings('s1', { enabledTools: undefined, bot: undefined })
    ).resolves.toBe(false)
    expect((await rig.dao.findById('s1'))?.updatedAt).toBe(500)
    expect(onChanged).not.toHaveBeenCalled()

    // null / 布尔 / 数字 / 字符串 / 对象 / 数组 往返
    clock.now = 600
    await service.updateSettings('s1', {
      knowledgeBases: null as never,
      triggerRun: true,
      userWordsThrough: 42,
      agentProfile: 'coding',
      model: { provider: 'faux', modelId: 'typed' }
    })
    const typed = (await rig.dao.findById('s1'))!.settings as Record<string, unknown>
    expect(typed.knowledgeBases).toBeNull()
    expect(typed.triggerRun).toBe(true)
    expect(typed.userWordsThrough).toBe(42)
    expect(typed.agentProfile).toBe('coding')
    expect(typed.model).toEqual({ provider: 'faux', modelId: 'typed' })
    const picked = await rig.dao.pickSettings('s1', [
      'knowledgeBases',
      'triggerRun',
      'userWordsThrough',
      'missingKey'
    ] as unknown as Array<keyof SessionSettings>)
    expect(picked).toEqual({
      knowledgeBases: null,
      triggerRun: true,
      userWordsThrough: 42,
      missingKey: null
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 缺失 id：false、无事件
    onChanged.mockClear()
    await expect(service.updateSettings('missing', { enabledTools: [] })).resolves.toBe(false)
    expect(onChanged).not.toHaveBeenCalled()
  })
})

describe('SESS-CAT-03 timestamp matrix', () => {
  it('rename/project/patch/touch/storageKind 只 bump updatedAt；touchActive 只 bump lastActiveAt；createdAt 不变', async () => {
    insertProject('p1')
    insertRawSession('s1', { createdAt: 100, updatedAt: 200, lastActiveAt: 300 })
    const { service, clock } = makeService()
    const created = 100

    clock.now = 1_000
    await service.renameSession('s1', 'Renamed', 'user')
    expect(await rig.dao.findById('s1')).toMatchObject({
      title: 'Renamed',
      createdAt: created,
      updatedAt: 1_000,
      lastActiveAt: 300
    })

    clock.now = 2_000
    await service.changeProject('s1', 'p1')
    expect(await rig.dao.findById('s1')).toMatchObject({
      projectId: 'p1',
      createdAt: created,
      updatedAt: 2_000,
      lastActiveAt: 300
    })

    clock.now = 3_000
    await service.updateSettings('s1', { enabledTools: ['mcp:a'] })
    expect(await rig.dao.findById('s1')).toMatchObject({
      createdAt: created,
      updatedAt: 3_000,
      lastActiveAt: 300
    })

    clock.now = 4_000
    await service.touch('s1')
    expect(await rig.dao.findById('s1')).toMatchObject({
      createdAt: created,
      updatedAt: 4_000,
      lastActiveAt: 300
    })

    clock.now = 5_000
    await service.updateStorageKind('s1', HARNESS_V3_JSONL)
    expect(await rig.dao.findById('s1')).toMatchObject({
      storageKind: HARNESS_V3_JSONL,
      createdAt: created,
      updatedAt: 5_000,
      lastActiveAt: 300
    })

    clock.now = 6_000
    await service.touchActive('s1')
    expect(await rig.dao.findById('s1')).toMatchObject({
      createdAt: created,
      updatedAt: 5_000,
      lastActiveAt: 6_000
    })
  })
})

describe('SESS-CAT-04 rename semantics', () => {
  it('带 origin 单条 UPDATE（title+titleOrigin 同提交）；坏 JSON+origin 无半更新；无 origin 保留旧 titleOrigin；缺失 id false；onChanged 恰一次', async () => {
    insertRawSession('s1', {
      settings: JSON.stringify({ titleOrigin: 'auto', enabledTools: ['mcp:a'] }),
      updatedAt: 200
    })
    insertRawSession('bad', { settings: '{bad', updatedAt: 200 })
    const { service, onChanged, clock } = makeService()

    clock.now = 1_000
    rig.sql.statements.length = 0
    await expect(service.renameSession('s1', 'New Title', 'user')).resolves.toBe(true)
    const updates = rig.sql.statements.filter((statement) => /^UPDATE sessions/i.test(statement))
    expect(updates).toHaveLength(1)
    expect(updates[0]).toContain("'$.titleOrigin'")
    expect(await rig.dao.findById('s1')).toMatchObject({
      title: 'New Title',
      updatedAt: 1_000,
      settings: { titleOrigin: 'user', enabledTools: ['mcp:a'] }
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 无 origin：保留旧 titleOrigin；只更新 title/updatedAt
    clock.now = 2_000
    await expect(service.renameSession('s1', 'No Origin')).resolves.toBe(true)
    expect(await rig.dao.findById('s1')).toMatchObject({
      title: 'No Origin',
      updatedAt: 2_000,
      settings: { titleOrigin: 'user', enabledTools: ['mcp:a'] }
    })
    expect(onChanged).toHaveBeenCalledTimes(2)

    // 缺失 id：false、无事件
    await expect(service.renameSession('missing', 'X', 'user')).resolves.toBe(false)
    expect(onChanged).toHaveBeenCalledTimes(2)

    // 坏 JSON + origin：抛错且 title/updatedAt/settings 原样（无半更新）
    const beforeBad = rig.raw.prepare('SELECT * FROM sessions WHERE id = ?').get('bad')
    await expect(service.renameSession('bad', 'Should Fail', 'user')).rejects.toThrow(
      /malformed JSON/i
    )
    expect(rig.raw.prepare('SELECT * FROM sessions WHERE id = ?').get('bad')).toEqual(beforeBad)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })
})

describe('SESS-CAT-05 bad JSON isolation', () => {
  it('坏 JSON 读回 {}、其他行正常、exists 跳过坏行；批量 patch 整体回滚', async () => {
    insertRawSession('good', {
      settings: JSON.stringify({ workingDirectory: '/w', tempDirOwner: 'owner' }),
      updatedAt: 200
    })
    insertRawSession('bad', { settings: '{bad', updatedAt: 200 })
    const { service, onChanged, clock } = makeService()

    const all = await rig.dao.findAll()
    expect(all.find((row) => row.id === 'good')?.settings).toEqual({
      workingDirectory: '/w',
      tempDirOwner: 'owner'
    })
    expect(all.find((row) => row.id === 'bad')?.settings).toEqual({})
    expect((await rig.dao.findById('bad'))?.settings).toEqual({})
    expect(await rig.dao.existsWithWorkingDirectory('/w')).toBe(true)
    expect(await rig.dao.existsWithTempDirOwner('owner')).toBe(true)
    expect(await rig.dao.existsWithWorkingDirectory('/missing')).toBe(false)
    expect(await rig.dao.existsWithTempDirOwner('missing')).toBe(false)

    // 批量 patch：第一条成功、第二条坏 JSON 抛错 -> 事务整体回滚，第一条不变
    clock.now = 5_000
    await expect(
      service.updateSettingsMany(['good', 'bad'], { enabledTools: ['mcp:x'] })
    ).rejects.toThrow(/malformed JSON/i)
    const good = await rig.dao.findById('good')
    expect(good).toMatchObject({
      updatedAt: 200,
      settings: { workingDirectory: '/w', tempDirOwner: 'owner' }
    })
    expect(rig.raw.prepare('SELECT settings FROM sessions WHERE id = ?').get('bad')).toEqual({
      settings: '{bad'
    })
    expect(onChanged).not.toHaveBeenCalled()
  })
})

describe('SESS-CAT-06 service create admission', () => {
  type MembershipMock = ReturnType<
    typeof vi.fn<
      (
        targets: ReadonlyArray<string | null | undefined>,
        options?: { trustedVirtualCarriers?: ReadonlyArray<string | null | undefined> }
      ) => () => void
    >
  >

  function makeMembership(knownProjects: Set<string>): {
    admitMembership: MembershipMock
    leases: Array<ReturnType<typeof vi.fn>>
  } {
    const leases: Array<ReturnType<typeof vi.fn>> = []
    const admitMembership: MembershipMock = vi.fn(
      (
        targets: ReadonlyArray<string | null | undefined>,
        options?: { trustedVirtualCarriers?: ReadonlyArray<string | null | undefined> }
      ) => {
        const trusted = (options?.trustedVirtualCarriers ?? []).filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
        for (const target of targets) {
          if (target === null || target === undefined) continue
          if (typeof target !== 'string' || target.trim().length === 0) {
            throw new ProjectMembershipBlockedError(String(target))
          }
          const isKnownHidden =
            target === KNOWLEDGE_PROJECT_ID ||
            target === KNOWLEDGE_USER_PROJECT_ID ||
            Object.values(REGISTRY_NOTE_PROJECT_IDS).includes(target)
          if (knownProjects.has(target)) continue
          if (isKnownHidden && trusted.includes(target)) continue
          throw new ProjectMembershipBlockedError(target)
        }
        const release = vi.fn()
        leases.push(release)
        return release
      }
    )
    return { admitMembership, leases }
  }

  it('admitMembership 调用与 trusted hidden 精确例外；形似/空白拒绝；admission 或 repository 抛错不 insert/不事件且释放 lease', async () => {
    insertProject('p1')
    const { admitMembership, leases } = makeMembership(new Set(['p1']))
    const { service, onChanged } = makeService({ membership: { admitMembership } })

    // 普通真实项目
    await service.createSession({ id: 's1', defaultTitle: 'S1', projectId: 'p1' })
    expect(admitMembership).toHaveBeenLastCalledWith(['p1'], {
      trustedVirtualCarriers: undefined
    })
    expect(leases.at(-1)).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 精确 trusted hidden：无项目行也通过，trusted 仅含该 id
    await service.createSession({
      id: 's2',
      defaultTitle: 'S2',
      projectId: KNOWLEDGE_PROJECT_ID,
      trustedVirtualCarriers: [KNOWLEDGE_PROJECT_ID]
    })
    expect(admitMembership).toHaveBeenLastCalledWith([KNOWLEDGE_PROJECT_ID], {
      trustedVirtualCarriers: [KNOWLEDGE_PROJECT_ID]
    })
    expect(leases.at(-1)).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledTimes(2)

    // 形似 id / 空白目标即使列入 trusted 也不得获得 trusted 例外
    admitMembership.mockClear()
    for (const bad of ['__bots', '__knowledge__fake', '   ']) {
      await expect(
        service.createSession({
          id: `bad-${bad.trim() || 'blank'}`,
          defaultTitle: 'Bad',
          projectId: bad,
          trustedVirtualCarriers: [bad]
        }),
        bad
      ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    }
    for (const call of admitMembership.mock.calls) {
      expect(call[1]).toEqual({ trustedVirtualCarriers: undefined })
    }
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(await rig.dao.findById('bad-blank')).toBeUndefined()

    // 空 projectId 拒绝
    await expect(
      service.createSession({ id: 'empty', defaultTitle: 'E', projectId: '' })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(onChanged).toHaveBeenCalledTimes(2)

    // admission 抛错：不 insert、不事件
    const failAdmit = vi.fn(() => {
      throw new ProjectMembershipBlockedError('denied')
    })
    const failingService = makeService({ membership: { admitMembership: failAdmit } }).service
    await expect(
      failingService.createSession({ id: 'denied', defaultTitle: 'D', projectId: 'p1' })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(await rig.dao.findById('denied')).toBeUndefined()
    expect(onChanged).toHaveBeenCalledTimes(2)

    // repository insert 抛错：lease 释放、不事件、原错传播
    const repo = Object.create(rig.dao) as SessionCatalogRepository
    const insertError = new Error('insert blocked')
    repo.insert = vi.fn(async () => {
      throw insertError
    })
    const repoRig = makeService({ membership: { admitMembership } }, repo)
    await expect(
      repoRig.service.createSession({ id: 'repo-fail', defaultTitle: 'R', projectId: 'p1' })
    ).rejects.toBe(insertError)
    expect(leases.at(-1)).toHaveBeenCalledTimes(1)
    expect(repoRig.onChanged).not.toHaveBeenCalled()
    expect(await rig.dao.findById('repo-fail')).toBeUndefined()
  })
})
