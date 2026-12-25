import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import type { DurableSession } from '../../durable/durableSession'
import type { KnowledgeAdminJob } from '../knowledgeTool'
import { KnowledgeAgentManager, type KnowledgeAgentManagerDeps } from '../librarianManager'
import { createKnowledgeCore, type KnowledgeCoreDeps } from '../core/core'
import { posixJoin } from '../core/paths'

const TARGET = {
  dir: '/kb/notes',
  bundle: 'knowledge/notes',
  baseAlias: 'notes',
  label: '知识库',
  folderDescriptions: true
}

const managers: KnowledgeAgentManager[] = []

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeManager(overrides: Partial<KnowledgeAgentManagerDeps> = {}): {
  manager: KnowledgeAgentManager
  createSession: Mock<KnowledgeAgentManagerDeps['createSession']>
  submitUser: ReturnType<typeof vi.fn>
  deleteSession: Mock<KnowledgeAgentManagerDeps['deleteSession']>
  publishChanged: Mock<() => void>
  externalDelete: (sessionId: string) => void
} {
  let externalDelete: ((sessionId: string) => void) | undefined
  const submitUser = vi.fn(async () => ({ error: 'halt' }))
  const fakeDurable = {
    closed: false,
    submitUser,
    currentConversation: async () => ({ id: 1 }),
    agentIdentity: () => undefined
  } as unknown as DurableSession
  const createSession = vi.fn<KnowledgeAgentManagerDeps['createSession']>(async () => 's1')
  const deleteSession = vi.fn<KnowledgeAgentManagerDeps['deleteSession']>(async () => undefined)
  const publishChanged = vi.fn()
  const manager = new KnowledgeAgentManager({
    sessionExists: () => true,
    isInFront: () => false,
    idleMs: 60000,
    now: () => 1000,
    signalsReady: async () => {},
    onExternalDelete: (fn) => {
      externalDelete = fn
    },
    createSession,
    openSession: async () => fakeDurable,
    deleteSession,
    publishChanged,
    librarianTitle: () => '管理员标题',
    ...overrides
  })
  managers.push(manager)
  return {
    manager,
    createSession: (overrides.createSession ?? createSession) as Mock<
      KnowledgeAgentManagerDeps['createSession']
    >,
    submitUser,
    deleteSession,
    publishChanged,
    externalDelete: (sessionId) => externalDelete?.(sessionId)
  }
}

function makeJob(dir = '/kb/notes'): KnowledgeAdminJob {
  return {
    kind: 'submit',
    submission: { base: 'notes' },
    target: { dir, label: 'notes', bundle: 'knowledge/notes' },
    baseAlias: 'notes',
    prepare: async () => 'prompt',
    finish: vi.fn(async () => ({}))
  } as unknown as KnowledgeAdminJob
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('KnowledgeAgentManager.openOrCreateLibrarianSession', () => {
  it('M01 首次打开以目标 binding 与管理员标题建会话并立即发布摘要', async () => {
    const { manager, createSession, publishChanged } = makeManager()
    const sid = await manager.openOrCreateLibrarianSession(TARGET)
    expect(sid).toBe('s1')
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession).toHaveBeenCalledWith(
      '/kb/notes',
      { bundle: 'knowledge/notes', baseAlias: 'notes', label: '知识库', folderDescriptions: true },
      '管理员标题'
    )
    expect(publishChanged).toHaveBeenCalledTimes(1)
    expect(await manager.listLibrarians()).toEqual([
      expect.objectContaining({
        bundle: 'knowledge/notes',
        sessionId: 's1',
        title: '管理员标题',
        busy: false,
        queued: 0
      })
    ])
  })

  it('M02 未给 librarianTitle 时标题回退且 binding 不带 folderDescriptions', async () => {
    const { manager, createSession } = makeManager({ librarianTitle: undefined })
    const target = {
      dir: '/kb/notes',
      bundle: 'knowledge/notes',
      baseAlias: 'notes',
      label: '知识库'
    }
    expect(await manager.openOrCreateLibrarianSession(target)).toBe('s1')
    expect(createSession).toHaveBeenCalledWith(
      '/kb/notes',
      { bundle: 'knowledge/notes', baseAlias: 'notes', label: '知识库' },
      'Knowledge librarian'
    )
    expect(createSession.mock.calls[0][1]).not.toHaveProperty('folderDescriptions')
    const [summary] = await manager.listLibrarians()
    expect(summary.title).toBe('Knowledge librarian')
  })

  it('M03 目录尾随斜杠归一后复用同一临时会话', async () => {
    const { manager, createSession } = makeManager()
    const first = await manager.openOrCreateLibrarianSession({ ...TARGET, dir: '/kb/notes///' })
    const second = await manager.openOrCreateLibrarianSession({ ...TARGET, dir: '/kb/notes' })
    expect(first).toBe('s1')
    expect(second).toBe('s1')
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(await manager.listLibrarians()).toHaveLength(1)
  })

  it('M04 createSession 挂起期间并发三次手动打开共享一次建会话', async () => {
    const gate = deferred<string>()
    const createSession = vi.fn<KnowledgeAgentManagerDeps['createSession']>(() => gate.promise)
    const { manager } = makeManager({ createSession })
    const p1 = manager.openOrCreateLibrarianSession(TARGET)
    const p2 = manager.openOrCreateLibrarianSession(TARGET)
    const p3 = manager.openOrCreateLibrarianSession(TARGET)
    expect(createSession).toHaveBeenCalledTimes(1)
    gate.resolve('s-conc')
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['s-conc', 's-conc', 's-conc'])
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(await manager.listLibrarians()).toHaveLength(1)
  })

  it('M05 建会话在途时 enqueue 与手动打开共享 in-flight 且任务正常落定', async () => {
    const gate = deferred<string>()
    const createSession = vi.fn<KnowledgeAgentManagerDeps['createSession']>(() => gate.promise)
    const { manager, submitUser } = makeManager({ createSession })
    const job = makeJob()
    const ticket = manager.enqueue(job, { call: undefined, toolCallId: 't' })
    const manual = manager.openOrCreateLibrarianSession(TARGET)
    gate.resolve('s-shared')
    expect(await manual).toBe('s-shared')
    const done = await ticket.done
    expect(done).toBeDefined()
    expect(job.finish).toHaveBeenCalledTimes(1)
    expect(submitUser).toHaveBeenCalledTimes(1)
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('M06 任务建好的会话可被后续手动打开直接复用', async () => {
    const createSession = vi.fn<KnowledgeAgentManagerDeps['createSession']>(async () => 's-enq')
    const { manager, submitUser } = makeManager({ createSession })
    const ticket = manager.enqueue(makeJob(), { call: undefined, toolCallId: 't' })
    await ticket.done
    expect(submitUser).toHaveBeenCalledTimes(1)
    expect(await manager.openOrCreateLibrarianSession(TARGET)).toBe('s-enq')
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(submitUser).toHaveBeenCalledTimes(1)
    expect(await manager.listLibrarians()).toEqual([
      expect.objectContaining({ sessionId: 's-enq', queued: 0 })
    ])
  })

  it('M07 既有会话已不存在时手动打开重建新会话', async () => {
    let exists = true
    const createSession = vi
      .fn<KnowledgeAgentManagerDeps['createSession']>()
      .mockResolvedValueOnce('s1')
      .mockResolvedValueOnce('s2')
    const { manager } = makeManager({
      sessionExists: (id) => (id === 's1' ? exists : true),
      createSession
    })
    expect(await manager.openOrCreateLibrarianSession(TARGET)).toBe('s1')
    exists = false
    expect(await manager.openOrCreateLibrarianSession(TARGET)).toBe('s2')
    expect(createSession).toHaveBeenCalledTimes(2)
    const list = await manager.listLibrarians()
    expect(list.map((s) => s.sessionId)).toEqual(['s2'])
  })

  it('M08 外部删除回调移除旧会话后手动打开可重建', async () => {
    const createSession = vi
      .fn<KnowledgeAgentManagerDeps['createSession']>()
      .mockResolvedValueOnce('s1')
      .mockResolvedValueOnce('s2')
    const rig = makeManager({ createSession })
    expect(await rig.manager.openOrCreateLibrarianSession(TARGET)).toBe('s1')
    rig.externalDelete('s1')
    expect(await rig.manager.listLibrarians()).toEqual([])
    expect(await rig.manager.openOrCreateLibrarianSession(TARGET)).toBe('s2')
    expect(createSession).toHaveBeenCalledTimes(2)
    expect((await rig.manager.listLibrarians()).map((s) => s.sessionId)).toEqual(['s2'])
  })

  it('M09 手动打开重置 idle 计时且前台驻留时不回收', async () => {
    vi.useFakeTimers()
    let inFront = false
    const { manager, deleteSession } = makeManager({
      idleMs: 1000,
      now: () => Date.now(),
      isInFront: () => inFront
    })
    expect(await manager.openOrCreateLibrarianSession(TARGET)).toBe('s1')
    await vi.advanceTimersByTimeAsync(600)
    expect(await manager.openOrCreateLibrarianSession(TARGET)).toBe('s1')
    await vi.advanceTimersByTimeAsync(500)
    expect(deleteSession).not.toHaveBeenCalled()
    inFront = true
    await vi.advanceTimersByTimeAsync(500)
    expect(deleteSession).not.toHaveBeenCalled()
    inFront = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(deleteSession).toHaveBeenCalledWith('s1')
    expect(await manager.listLibrarians()).toEqual([])
  })

  it('M10 建会话失败清理 in-flight 可重试，非法目录与关停态拒绝', async () => {
    const createSession = vi
      .fn<KnowledgeAgentManagerDeps['createSession']>()
      .mockRejectedValueOnce(new Error('factory down'))
      .mockResolvedValueOnce('s-ok')
    const { manager } = makeManager({ createSession })
    await expect(manager.openOrCreateLibrarianSession(TARGET)).rejects.toThrow('factory down')
    await expect(manager.openOrCreateLibrarianSession(TARGET)).resolves.toBe('s-ok')
    expect(createSession).toHaveBeenCalledTimes(2)
    await expect(manager.openOrCreateLibrarianSession({ ...TARGET, dir: '/' })).rejects.toThrow(
      'librarian target directory is required'
    )
    expect(createSession).toHaveBeenCalledTimes(2)
    manager.dispose()
    await expect(manager.openOrCreateLibrarianSession(TARGET)).rejects.toThrow('shutting down')
  })
})

interface CoreRigOptions {
  userDirs?: string[]
  projects?: Array<{ id: string; name: string }>
  botKeys?: string[]
  botName?: string
}

function makeCoreRig(opts: CoreRigOptions = {}): ReturnType<typeof createKnowledgeCore> {
  const projects = new Map((opts.projects ?? []).map((p) => [p.id, p]))
  const botSet = new Set(opts.botKeys ?? [])
  const userDirs = opts.userDirs ?? []
  const paths: KnowledgeCoreDeps['paths'] = {
    getUserRoot: () => '/u',
    getShuvixRoot: () => '/s',
    getBuiltinRoot: () => '/b',
    join: posixJoin,
    dirExists: () => false,
    language: () => 'zh',
    builtinDisplayName: () => 'Manual'
  }
  return createKnowledgeCore({
    paths,
    fs: {} as never,
    gitEnvFor: () => ({}) as never,
    listMarkdownFiles: async () => ({ files: [], truncated: false }),
    listSubdirectoriesSync: (dir) => (dir === '/u' ? userDirs : []),
    dirExistsSync: () => false,
    publish: () => {},
    catalog: {
      session: () => undefined,
      sessionProject: () => undefined,
      projectKnowledgeBases: () => undefined,
      projectById: (id) => projects.get(id),
      activeProjects: () => [],
      botKeyOfSession: () => null,
      botDisplayNameOf: () => opts.botName
    },
    projectExists: (id) => projects.has(id),
    botExists: (key) => botSet.has(key),
    t: (key) => key,
    warn: () => {}
  })
}

describe('librarianTargetForBundle', () => {
  it('C01 普通项目库返回精确管理员目标', () => {
    const core = makeCoreRig({ projects: [{ id: 'p1', name: 'Alpha' }] })
    expect(core.librarianTargetForBundle(' /projects/p1/ ')).toEqual({
      bundle: 'projects/p1',
      dir: '/s/projects/p1',
      baseAlias: 'project',
      label: 'project "Alpha"',
      folderDescriptions: true
    })
  })

  it('C02 空名项目 label 回退项目 id，隐藏项目与非法层级返回 null', () => {
    // 实现取 project.name || project.id，name 为空串时回退为 id 'p2'
    const core = makeCoreRig({
      projects: [
        { id: 'p2', name: '' },
        { id: KNOWLEDGE_PROJECT_ID, name: 'Hidden knowledge carrier' }
      ]
    })
    expect(core.librarianTargetForBundle('projects/p2')).toEqual({
      bundle: 'projects/p2',
      dir: '/s/projects/p2',
      baseAlias: 'project',
      label: 'project "p2"',
      folderDescriptions: true
    })
    for (const bundle of [
      `projects/${KNOWLEDGE_PROJECT_ID}`,
      'projects/nope',
      'projects',
      'projects/p1/sub'
    ]) {
      expect(core.librarianTargetForBundle(bundle)).toBeNull()
    }
  })

  it('C03 bot 库 displayName 去空白后写入 label', () => {
    const core = makeCoreRig({ botKeys: ['bkey'], botName: '  小助  ' })
    expect(core.librarianTargetForBundle('bots/bkey')).toEqual({
      bundle: 'bots/bkey',
      dir: '/s/bots/bkey',
      baseAlias: 'bot',
      label: 'bot "小助"',
      folderDescriptions: true
    })
  })

  it('C04 bot 无名称时 label 为 bot，不存在 bot 与子路径返回 null', () => {
    for (const botName of [undefined, '   ']) {
      const core = makeCoreRig({ botKeys: ['bkey'], botName })
      expect(core.librarianTargetForBundle('bots/bkey')).toEqual({
        bundle: 'bots/bkey',
        dir: '/s/bots/bkey',
        baseAlias: 'bot',
        label: 'bot',
        folderDescriptions: true
      })
      expect(core.librarianTargetForBundle('bots/nope')).toBeNull()
      expect(core.librarianTargetForBundle('bots/bkey/sub')).toBeNull()
    }
  })

  it('C05 用户库返回目标且不带 folderDescriptions', () => {
    const core = makeCoreRig({ userDirs: ['notes'] })
    const target = core.librarianTargetForBundle('knowledge/notes')
    expect(target).toEqual({
      bundle: 'knowledge/notes',
      dir: '/u/notes',
      baseAlias: 'notes',
      label: 'knowledge base "notes"'
    })
    expect(target).not.toHaveProperty('folderDescriptions')
  })

  it('C06 用户库名按 NFC 匹配并保留目录原名作为 bundle 与 baseAlias', () => {
    const nfd = 'cafe\u0301'
    const core = makeCoreRig({ userDirs: [nfd] })
    const expected = {
      bundle: `knowledge/${nfd}`,
      dir: `/u/${nfd}`,
      baseAlias: nfd,
      label: `knowledge base "${nfd}"`
    }
    expect(core.librarianTargetForBundle('knowledge/café')).toEqual(expected)
    expect(core.librarianTargetForBundle(`knowledge/${nfd}`)).toEqual(expected)
  })

  it('C07 不存在、子路径、隐藏名、内置库与空白输入均返回 null', () => {
    const core = makeCoreRig({ userDirs: ['notes', '.secret'] })
    for (const bundle of [
      'knowledge/ghost',
      'knowledge/notes/sub',
      'knowledge/.secret',
      'builtin/shuvix',
      'builtin',
      '',
      '   ',
      '/'
    ]) {
      expect(core.librarianTargetForBundle(bundle)).toBeNull()
    }
  })
})
