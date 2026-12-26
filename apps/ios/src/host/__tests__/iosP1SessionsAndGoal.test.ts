/**
 * iOS 宿主 Sessions / KnowledgeBases / Fork / Goal / SubAgent 桥接单测
 * （KB-IOS-01 / FORK-IOS-01..02 / GOAL-IOS-01 / SUB-IOS-01）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurableSession, SessionHostDeps, SubAgentManager } from '@shuvix/agent-runtime'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { GOAL_OBJECTIVE_MAX_CHARS } from '@shuvix/chat-protocol/types/goal'
import type { Storage } from '@earendil-works/pi-durable'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const SETTINGS_FILE = 'ios-settings.json'

interface FakeDurableConfig {
  messages?: Array<{ id: string; role: string }>
  busy?: boolean
  branchAtResult?: { ok: true } | { ok: false; reason: 'not_found' | 'closed' }
  steerResult?: { error?: string }
  steerThrows?: Error
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const durableOverrides = new Map<string, FakeDurableConfig>()
  const copiedStorages = new Set<string>()
  const deletedStorages: string[] = []
  const subAgentOverrides: {
    continueTask?: SubAgentManager['continueTask']
    destroy?: SubAgentManager['destroy']
    interrupt?: SubAgentManager['interrupt']
  } = {}
  let status: SandboxStatus = { phase: 'idle' }
  let resetForkedStateImpl:
    | ((
        storage: Storage,
        opts?: { keepLock?: boolean; sessionId?: string }
      ) => Promise<{ lockKept: boolean }>)
    | null = null

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn<() => Promise<unknown>>(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn<() => Promise<void>>(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn<() => Promise<void>>(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  const copyStorage = vi.fn(async (_fromId: string, toId: string) => {
    copiedStorages.add(toId)
  })
  const openStorage = vi.fn(async () => ({}) as Storage)
  const deleteStorage = vi.fn(async (id: string) => {
    copiedStorages.delete(id)
    deletedStorages.push(id)
  })

  return {
    files,
    durableOverrides,
    copiedStorages,
    deletedStorages,
    subAgentOverrides,
    driver,
    copyStorage,
    openStorage,
    deleteStorage,
    getResetForkedState: () => resetForkedStateImpl,
    setResetForkedState: (
      fn:
        | ((
            storage: Storage,
            opts?: { keepLock?: boolean; sessionId?: string }
          ) => Promise<{ lockKept: boolean }>)
        | null
    ) => {
      resetForkedStateImpl = fn
    },
    resetSqlite: vi.fn(),
    reset() {
      files.clear()
      durableOverrides.clear()
      copiedStorages.clear()
      deletedStorages.length = 0
      delete subAgentOverrides.continueTask
      delete subAgentOverrides.destroy
      delete subAgentOverrides.interrupt
      resetForkedStateImpl = null
      this.resetSqlite.mockReset()
      copyStorage.mockClear()
      openStorage.mockClear()
      deleteStorage.mockClear()
      status = { phase: 'idle' }
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

function buildFakeDurable(sessionId: string, cfg: FakeDurableConfig): DurableSession {
  return {
    id: sessionId,
    viewSnapshot: vi.fn(async () => ({
      messages: cfg.messages ?? []
    })),
    whileIdle: vi.fn(async (fn: () => Promise<void>) => {
      if (cfg.busy) return { ok: false as const, reason: 'busy' as const }
      await fn()
      return { ok: true as const, value: undefined }
    }),
    branchAt: vi.fn(async () => cfg.branchAtResult ?? { ok: true as const }),
    steer: vi.fn(async () => {
      if (cfg.steerThrows) throw cfg.steerThrows
      return cfg.steerResult ?? {}
    }),
    pendingInputs: vi.fn(() => []),
    redaction: undefined
  } as unknown as DurableSession
}

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../iosSessionStorage', () => ({
  createIosSessionStorage: () => ({
    openStorage: mocks.openStorage,
    storageExists: async (id: string) =>
      mocks.durableOverrides.has(id) || mocks.copiedStorages.has(id),
    deleteStorage: mocks.deleteStorage,
    copyStorage: mocks.copyStorage
  })
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.files.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.files.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.files.delete(relPath)
  }),
  listHostDir: vi.fn(async (relPath = '') => {
    const normalized = relPath.replace(/^\/+|\/+$/g, '')
    const prefix = normalized ? `${normalized}/` : ''
    const seen = new Map<string, boolean>()
    for (const key of mocks.files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash < 0) {
        if (!seen.has(rest)) seen.set(rest, false)
      } else {
        seen.set(rest.slice(0, slash), true)
      }
    }
    return [...seen.entries()]
      .map(([name, isDirectory]) => ({ name, isDirectory }))
      .sort((a, b) => a.name.localeCompare(b.name))
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))
vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: mocks.resetSqlite
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    forkSessionCore: vi.fn((params, ports) => {
      const customReset = mocks.getResetForkedState()
      return actual.forkSessionCore(params, {
        ...ports,
        ...(customReset ? { resetForkedState: customReset } : {})
      })
    }),
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      const realHost = actual.createSessionHost(deps)
      const origPeek = realHost.peek.bind(realHost)
      const origOpen = realHost.open.bind(realHost)
      const origDelete = realHost.delete.bind(realHost)
      realHost.peek = async (sessionId: string) => {
        const cfg = mocks.durableOverrides.get(sessionId)
        if (cfg) return buildFakeDurable(sessionId, cfg)
        return origPeek(sessionId)
      }
      realHost.open = async (sessionId: string) => {
        const cfg = mocks.durableOverrides.get(sessionId) ?? mocks.durableOverrides.get('*')
        if (cfg) return buildFakeDurable(sessionId, cfg)
        return origOpen(sessionId)
      }
      realHost.adoptForkedAgent = vi.fn()
      realHost.delete = async (sessionId: string) => {
        mocks.durableOverrides.delete(sessionId)
        mocks.copiedStorages.delete(sessionId)
        await origDelete(sessionId)
      }
      return realHost
    }),
    createSubAgentManager: vi.fn((deps: Parameters<typeof actual.createSubAgentManager>[0]) => {
      const realMgr = actual.createSubAgentManager(deps)
      const origContinue = realMgr.continueTask.bind(realMgr)
      const origDestroy = realMgr.destroy.bind(realMgr)
      const origInterrupt = realMgr.interrupt.bind(realMgr)
      realMgr.continueTask = (...args) =>
        mocks.subAgentOverrides.continueTask
          ? mocks.subAgentOverrides.continueTask(...args)
          : origContinue(...args)
      realMgr.destroy = (...args) =>
        mocks.subAgentOverrides.destroy
          ? mocks.subAgentOverrides.destroy(...args)
          : origDestroy(...args)
      realMgr.interrupt = (...args) =>
        mocks.subAgentOverrides.interrupt
          ? mocks.subAgentOverrides.interrupt(...args)
          : origInterrupt(...args)
      return realMgr
    })
  }
})

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function seedSettings(settings: Record<string, string>): void {
  mocks.files.set(SETTINGS_FILE, JSON.stringify(settings))
}

beforeEach(() => {
  mocks.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

// ── KnowledgeBases ─────────────────────────────────────────────────────────────

describe('createIosWindowApi · Session KnowledgeBases', () => {
  it('KB-IOS-01 session.updateKnowledgeBases 去空白/滤空/去重保序落库、支持清空、非法/不存在拒绝且不广播', async () => {
    const api = await createApi()
    const session = await api.session.create({ title: 'KB Session' })
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const res = await api.session.updateKnowledgeBases({
      id: session.id,
      knowledgeBases: ['  docs  ', '', '   ', 'guides', 'docs', 'api']
    })
    expect(res).toEqual({ success: true })
    expect(events).toContainEqual({ type: 'session.configChanged', sessionId: session.id })

    const updated = await api.session.getById(session.id)
    expect(updated?.settings.knowledgeBases).toEqual(['docs', 'guides', 'api'])

    // 跨重启重建后保持持久化
    const api2 = await createApi()
    expect((await api2.session.getById(session.id))?.settings.knowledgeBases).toEqual([
      'docs',
      'guides',
      'api'
    ])

    // 显式清空 []
    events.length = 0
    expect(await api.session.updateKnowledgeBases({ id: session.id, knowledgeBases: [] })).toEqual({
      success: true
    })
    expect((await api.session.getById(session.id))?.settings.knowledgeBases).toEqual([])
    expect(events).toContainEqual({ type: 'session.configChanged', sessionId: session.id })

    // 会话不存在或非数组参数返回 { success: false } 且不广播
    events.length = 0
    expect(
      await api.session.updateKnowledgeBases({ id: 'no-such-id', knowledgeBases: ['docs'] })
    ).toEqual({ success: false })
    expect(
      await api.session.updateKnowledgeBases({
        id: session.id,
        knowledgeBases: 'not-an-array' as unknown as string[]
      })
    ).toEqual({ success: false })
    expect(events).toEqual([])
    off()
  })
})

// ── Session Fork ───────────────────────────────────────────────────────────────

describe('createIosWindowApi · Session Fork', () => {
  it('FORK-IOS-01 空源会话 fork 继承设置/tempDirOwner/ACL/产物/文件库关联、按语言生成标题、拒绝非法场景', async () => {
    seedSettings({ 'general.language': 'zh' })
    mocks.files.set('tracking/t1.md', '# Track 1')
    const api0 = await createApi()

    const source = await api0.session.create({ title: '架构讨论' })
    await api0.session.updateEnabledTools({ id: source.id, enabledTools: ['mcp:custom-srv'] })
    await api0.session.updateKnowledgeBases({ id: source.id, knowledgeBases: ['kb-alpha'] })
    await api0.agent.setThinkingLevel({ sessionId: source.id, level: 'medium' })
    // 写入 model 到持久化会话表模拟已选模型，同时写入源会话产物
    const sessionsRaw = JSON.parse(mocks.files.get('ios-sessions.json')!) as Array<{
      id: string
      settings: Record<string, unknown>
    }>
    const srcRow = sessionsRaw.find((r) => r.id === source.id)!
    srcRow.settings.model = { provider: 'openai', modelId: 'gpt-5' }
    mocks.files.set('ios-sessions.json', JSON.stringify(sessionsRaw))
    mocks.files.set(`artifacts/${source.id}/spec.md`, '# Spec\nHello')

    // 重建 api 装载产物和模型
    const api = await createApi()
    // 关联文件库附件到源会话
    const added = await api.library.add({
      source: 'import',
      sessionId: source.id,
      item: {
        kind: 'bytes',
        name: 'report.txt',
        mimeType: 'text/plain',
        dataBase64: btoa('hello file library')
      }
    })
    expect(added.ok).toBe(true)

    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    // 第一次 fork（空源会话）
    const fork1Res = await api.session.fork({ sessionId: source.id })
    expect(fork1Res.success).toBe(true)
    if (!fork1Res.success) return

    const fork1 = await api.session.getById(fork1Res.sessionId)
    expect(fork1).not.toBeNull()
    expect(fork1!.title).toBe('架构讨论 · 分支')
    expect(fork1!.projectId).toBe(source.projectId)
    expect(fork1!.parentId).toBe(source.parentId)
    expect(fork1!.settings.enabledTools).toEqual(['mcp:custom-srv'])
    expect(fork1!.settings.knowledgeBases).toEqual(['kb-alpha'])
    expect(fork1!.settings.model).toEqual({ provider: 'openai', modelId: 'gpt-5' })
    expect(fork1!.settings.thinkingLevel).toBe('medium')
    expect(fork1!.settings.tempDirOwner).toBe(source.id)
    const sourceWithWorkdir = source as typeof source & { workingDirectory?: string | null }
    expect(fork1!.settings.workingDirectory).toBe(sourceWithWorkdir.workingDirectory)
    expect(fork1!.settings.workingDirectory).toContain(source.id)
    expect(events.some((e) => e.type === 'session.listChanged')).toBe(true)

    // ACL 已初始化、产物与文件库关联已复制
    const acl = await api.session.listAcl(fork1!.id)
    expect(Array.isArray(acl)).toBe(true)
    expect(await api.artifact.list({ sessionId: fork1!.id })).toHaveLength(1)
    expect((await api.artifact.read({ sessionId: fork1!.id, name: 'spec.md' }))?.content).toBe(
      '# Spec\nHello'
    )
    const timeline = await api.library.timeline()
    const linkedSessionIds = timeline.entries.map((e) => e.sessionId)
    expect(linkedSessionIds).toContain(source.id)
    expect(linkedSessionIds).toContain(fork1!.id)

    // 二次链式 fork 保持原 tempDirOwner === source.id
    const fork2Res = await api.session.fork({ sessionId: fork1!.id })
    expect(fork2Res.success).toBe(true)
    if (fork2Res.success) {
      const fork2 = await api.session.getById(fork2Res.sessionId)
      expect(fork2!.settings.tempDirOwner).toBe(source.id)
    }

    // 子会话 fork 继承非空 parentId
    const childSrc = await api.session.create({ title: '子会话', parentId: source.id })
    const childForkRes = await api.session.fork({ sessionId: childSrc.id })
    expect(childForkRes.success).toBe(true)
    if (childForkRes.success) {
      const childFork = await api.session.getById(childForkRes.sessionId)
      expect(childFork!.parentId).toBe(source.id)
    }

    // 默认标题保持原样（zh: 新对话；en: New Chat）
    const defaultZh = await api.session.create({ title: '新对话' })
    const defaultZhFork = await api.session.fork({ sessionId: defaultZh.id })
    expect(defaultZhFork.success).toBe(true)
    if (defaultZhFork.success) {
      expect((await api.session.getById(defaultZhFork.sessionId))?.title).toBe('新对话')
    }

    await api.settings.set({ key: 'general.language', value: 'en' })
    const defaultEn = await api.session.create({ title: 'New Chat' })
    const defaultEnFork = await api.session.fork({ sessionId: defaultEn.id })
    expect(defaultEnFork.success).toBe(true)
    if (defaultEnFork.success) {
      expect((await api.session.getById(defaultEnFork.sessionId))?.title).toBe('New Chat')
    }
    const namedEn = await api.session.create({ title: 'Roadmap' })
    const namedEnFork = await api.session.fork({ sessionId: namedEn.id })
    expect(namedEnFork.success).toBe(true)
    if (namedEnFork.success) {
      expect((await api.session.getById(namedEnFork.sessionId))?.title).toBe('Roadmap · fork')
    }

    // 空源会话传 messageId 返回 invalid_target
    expect(await api.session.fork({ sessionId: source.id, messageId: '2' })).toEqual({
      success: false,
      reason: 'invalid_target'
    })

    // 笔记本会话 / 隐藏项目会话返回 not_forkable
    const trackingNote = await api.tracking.openNote({ fileName: 't1.md' })
    expect(await api.session.fork({ sessionId: trackingNote.id })).toEqual({
      success: false,
      reason: 'not_forkable'
    })
    off()
  })

  it('FORK-IOS-02 非空源会话空闲拷贝分支、源忙返回 busy、branchAt 失败回滚清理半成品与产物', async () => {
    mocks.setResetForkedState(async () => ({ lockKept: true }))
    const api0 = await createApi()
    const source = await api0.session.create({ title: 'Live Chat' })
    mocks.files.set(`artifacts/${source.id}/chart.svg`, '<svg aria-label="Chart"></svg>')

    const api = await createApi()

    // 1. 源会话忙 -> busy
    mocks.durableOverrides.set(source.id, {
      messages: [{ id: '2', role: 'assistant' }],
      busy: true
    })
    expect(await api.session.fork({ sessionId: source.id })).toEqual({
      success: false,
      reason: 'busy'
    })

    // 2. 空闲拷贝 + branchAt 成功
    mocks.durableOverrides.set(source.id, {
      messages: [
        { id: '1', role: 'user' },
        { id: '2', role: 'assistant' }
      ],
      busy: false
    })
    mocks.durableOverrides.set('*', { branchAtResult: { ok: true } })

    const okFork = await api.session.fork({ sessionId: source.id, messageId: '2' })
    expect(okFork.success).toBe(true)
    expect(mocks.copyStorage).toHaveBeenCalledWith(
      source.id,
      okFork.success ? okFork.sessionId : ''
    )

    // 3. branchAt 返回 not_found -> 回滚清理半成品 fork 行与复制出的产物
    const beforeCount = (await api.session.list()).length
    mocks.durableOverrides.set('*', { branchAtResult: { ok: false, reason: 'not_found' } })
    const failedFork = await api.session.fork({ sessionId: source.id, messageId: '2' })
    expect(failedFork).toEqual({ success: false, reason: 'invalid_target' })
    expect((await api.session.list()).length).toBe(beforeCount)

    // 确认没有残留不属于 source 或 okFork 的产物文件
    const artifactKeys = [...mocks.files.keys()].filter((k) => k.startsWith('artifacts/'))
    const allowedIds = new Set([source.id, ...(okFork.success ? [okFork.sessionId] : [])])
    for (const k of artifactKeys) {
      const sid = k.split('/')[1]
      expect(allowedIds.has(sid), `leftover artifact ${k}`).toBe(true)
    }
  })
})

// ── Goal Mode ──────────────────────────────────────────────────────────────────

describe('createIosWindowApi · Goal Mode', () => {
  it('GOAL-IOS-01 agent.goalStart 资格校验、创建管理员并授 write ACL/标题、admitSteer 失败回滚无残留', async () => {
    seedSettings({ 'general.language': 'zh' })
    mocks.files.set('tracking/g.md', '# Track')
    mocks.files.set(
      'bots/helper.md',
      ['---', 'shuvix: bot v2', 'name: helper', 'description: Helper', '---', '', 'Hi'].join('\n')
    )
    const api = await createApi()

    const worker = await api.session.create({ title: '支付重构' })
    const child = await api.session.create({ title: '子任务', parentId: worker.id })
    const botSession = await api.session.create({ title: 'Bot Chat', bot: 'helper' })
    const notebook = await api.tracking.openNote({ fileName: 'g.md' })

    // 空/超长目标拒绝
    expect((await api.agent.goalStart({ sessionId: worker.id, objective: '   ' })).ok).toBe(false)
    expect(
      (
        await api.agent.goalStart({
          sessionId: worker.id,
          objective: 'x'.repeat(GOAL_OBJECTIVE_MAX_CHARS + 1)
        })
      ).ok
    ).toBe(false)

    // 笔记本 / 子会话 / bot 拒绝
    for (const ineligible of [notebook, child, botSession]) {
      const r = await api.agent.goalStart({ sessionId: ineligible.id, objective: '完成目标' })
      expect(r.ok, ineligible.title).toBe(false)
    }

    // 正常会话成功创建管理员、标记 goalManagerOf、对原会话授 write ACL、设管理员标题
    mocks.durableOverrides.set('*', { steerResult: {} })
    const started = await api.agent.goalStart({
      sessionId: worker.id,
      objective: '上线新版支付流程'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const manager = await api.session.getById(started.sessionId)
    expect(manager).not.toBeNull()
    expect(manager!.settings.goalManagerOf).toBe(worker.id)
    expect(manager!.title).toBe('目标 · 支付重构')

    const acl = await api.session.listAcl(manager!.id)
    expect(
      acl.some((e) => e.kind === 'session' && e.target === worker.id && e.access === 'write')
    ).toBe(true)

    // 对管理员自身再调 goalStart 拒绝
    const selfGoal = await api.agent.goalStart({
      sessionId: manager!.id,
      objective: '套娃目标'
    })
    expect(selfGoal.ok).toBe(false)

    // admitSteer 失败时回滚清理管理员会话（session.list 无残留）
    const worker2 = await api.session.create({ title: '回滚验证' })
    const idsBefore = new Set((await api.session.list()).map((s) => s.id))
    mocks.durableOverrides.set('*', { steerResult: { error: 'admit rejected' } })

    const failed = await api.agent.goalStart({
      sessionId: worker2.id,
      objective: '触发回滚'
    })
    expect(failed).toEqual({ ok: false, error: 'admit rejected' })
    const idsAfter = new Set((await api.session.list()).map((s) => s.id))
    expect([...idsAfter]).toEqual([...idsBefore])
  })
})

// ── SubAgent Control ───────────────────────────────────────────────────────────

describe('createIosWindowApi · SubAgent Control', () => {
  it('SUB-IOS-01 subAgentPrompt / subSessionDestroy / subSessionInterrupt 正常暴露且对不存在与异步异常安全返回', async () => {
    const api = await createApi()

    expect(typeof api.agent.subAgentPrompt).toBe('function')
    expect(typeof api.agent.subSessionDestroy).toBe('function')
    expect(typeof api.agent.subSessionInterrupt).toBe('function')

    // 传入不存在的 subSessionId 安全返回 { success: true }
    await expect(
      api.agent.subAgentPrompt({ subSessionId: 'missing-sub-1', text: 'continue' })
    ).resolves.toEqual({ success: true })
    await expect(api.agent.subSessionDestroy('missing-sub-1')).resolves.toEqual({ success: true })
    await expect(api.agent.subSessionInterrupt('missing-sub-1')).resolves.toEqual({
      success: true
    })

    // 底层异步 reject 时同样安全返回 { success: true } 且不产生未捕获 rejection
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      mocks.subAgentOverrides.continueTask = vi.fn(async () => {
        throw new Error('continue boom')
      })
      mocks.subAgentOverrides.destroy = vi.fn(async () => {
        throw new Error('destroy boom')
      })
      mocks.subAgentOverrides.interrupt = vi.fn(async () => {
        throw new Error('interrupt boom')
      })

      await expect(
        api.agent.subAgentPrompt({ subSessionId: 'sub-err', text: 'go' })
      ).resolves.toEqual({ success: true })
      await expect(api.agent.subSessionDestroy('sub-err')).resolves.toEqual({ success: true })
      await expect(api.agent.subSessionInterrupt('sub-err')).resolves.toEqual({ success: true })

      // 等待微任务清空，确认 void continueTask(...).catch(...) 已吞掉异常无 unhandledRejection
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toEqual([])
      expect(mocks.subAgentOverrides.continueTask).toHaveBeenCalledTimes(1)
      expect(mocks.subAgentOverrides.destroy).toHaveBeenCalledTimes(1)
      expect(mocks.subAgentOverrides.interrupt).toHaveBeenCalledTimes(1)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
