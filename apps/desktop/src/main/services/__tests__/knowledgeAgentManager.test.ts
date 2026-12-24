/**
 * KnowledgeAgentManager：按库串行的临时管理员会话队列、nudge 与 `next` 读取、actor 组装、
 * 异常全部落 `done`（不 reject）、侧栏摘要、空闲回收、外部删除的跨条目串行与 dispose。
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { EntryRecord } from '@earendil-works/pi-durable'
import type {
  DurableSession,
  KnowledgeAdminJob,
  KnowledgeAdminJobDone,
  KnowledgeAdminTicket
} from '@shuvix/agent-runtime'
import { NEXT_NUDGE_TEXT } from '@shuvix/agent-runtime'
import type { KnowledgeAdminFinishInput } from '@shuvix/agent-runtime'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import type { KnowledgeAgentManagerDeps } from '../knowledgeAgentManager'

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../../i18n', () => ({
  t: (key: string) => (key === 'knowledge.librarianTitle' ? 'Knowledge librarian' : key)
}))
const sessionRecordsSpies = vi.hoisted(() => ({ findAll: vi.fn(), findById: vi.fn() }))
vi.mock('../../sessionRecords', () => ({ sessionRecords: sessionRecordsSpies }))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: vi.fn() } }))

import { KnowledgeAgentManager } from '../knowledgeAgentManager'

const SUBMITTER = 'shuvix-work/submitter'
const STRUCT = (tag: string): Record<string, unknown> => ({
  accepted: true,
  entries: [],
  report: tag
})

function deferred<T>(): {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
} {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush(n = 15): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

const okResult = (
  tag = 'ok'
): { content: Array<{ type: 'text'; text: string }>; details: { action: 'submit' } } => ({
  content: [{ type: 'text' as const, text: tag }],
  details: { action: 'submit' as const }
})

function nextEntry(
  id: number,
  value: unknown,
  opts: { toolName?: string; isError?: boolean } = {}
): EntryRecord {
  return {
    id: id as never,
    conversationId: 1 as never,
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: `tc-${id}`,
        toolName: opts.toolName ?? 'next',
        content: [{ type: 'text', text: 'done' }],
        details: value === undefined ? undefined : ({ result: value } as never),
        isError: opts.isError ?? false,
        timestamp: 0
      }
    ]
  } as EntryRecord
}

interface SubmitOptionsLike {
  requestId?: string
  source?: { kind: string }
  onAdmitted?: (info: { entryId?: number }) => void
}

type SubmitResult = { error?: string; cutShort?: string }

class FakeDurable {
  closed = false
  readonly entriesList: EntryRecord[] = []
  nextId = 100
  readonly submitCalls: Array<{ prompt: string; options: SubmitOptionsLike }> = []
  readonly entriesQueries: Array<{ minEntryId?: number }> = []
  readonly notify = vi.fn()
  readonly writeNotice = vi.fn()
  readonly requestUserInput = vi.fn()
  agentIdentityImpl: () => unknown = () => ({
    profileName: 'knowledge-writer',
    kind: 'root',
    getModelConfig: () => ({ provider: 'anthropic', model: 'm-x', capabilities: {} })
  })
  /** 脚本：第 n 次 submitUser（0 起）做什么；返回 submitUser 的落定值 */
  onSubmit: (ctx: {
    durable: FakeDurable
    prompt: string
    callIndex: number
    options: SubmitOptionsLike
  }) => Promise<SubmitResult> = async ({ durable }) => {
    durable.pushNext(STRUCT('default'))
    return {}
  }
  entriesImpl?: (
    query: { minEntryId?: number },
    limit: number,
    cursor: string | undefined
  ) => Promise<{ items: EntryRecord[]; next?: string }>

  constructor(readonly sessionId: string) {}

  async submitUser(prompt: string, options: SubmitOptionsLike = {}): Promise<SubmitResult> {
    const callIndex = this.submitCalls.length
    this.submitCalls.push({ prompt, options })
    const entryId = this.nextId
    this.nextId += 10
    options.onAdmitted?.({ entryId })
    return this.onSubmit({ durable: this, prompt, callIndex, options })
  }

  pushNext(
    structured: unknown,
    id?: number,
    extra: { isError?: boolean; toolName?: string } = {}
  ): void {
    const eid = id ?? this.nextId - 9
    this.entriesList.push(nextEntry(eid, structured, extra))
  }

  async currentConversation(): Promise<{ id: number; entries: unknown }> {
    return { id: 1, entries: this.entries }
  }

  entries = async (
    query: { minEntryId?: number },
    limit = 256,
    cursor?: string
  ): Promise<{ items: EntryRecord[]; next?: string }> => {
    this.entriesQueries.push(query)
    if (this.entriesImpl) return this.entriesImpl(query, limit, cursor)
    const from = query.minEntryId ?? 0
    const matching = this.entriesList.filter((e) => Number(e.id) >= from)
    return { items: matching }
  }

  agentIdentity(_conversationId: number): unknown {
    return this.agentIdentityImpl()
  }

  asDurable(): DurableSession {
    return this as unknown as DurableSession
  }
}

interface MockJob extends KnowledgeAdminJob {
  prepare: Mock<() => Promise<string>>
  finish: Mock<(input: KnowledgeAdminFinishInput) => Promise<KnowledgeAdminJobDone>>
}

interface Env {
  manager: KnowledgeAgentManager
  deps: KnowledgeAgentManagerDeps & {
    createSession: Mock<
      (bundleDir: string, binding: KnowledgeLibrarianBinding, title: string) => Promise<string>
    >
    openSession: Mock<(sessionId: string) => Promise<DurableSession>>
    sessionExists: Mock<(sessionId: string) => boolean | Promise<boolean>>
    signalsReady: Mock<(sessionId: string) => Promise<void>>
    isInFront: Mock<(sessionId: string) => boolean | Promise<boolean>>
    deleteSession: Mock<(sessionId: string) => Promise<void>>
    onExternalDelete: Mock<(listener: (sessionId: string) => void) => void>
    publishChanged: Mock<() => void>
  }
  durables: Map<string, FakeDurable>
  externalListeners: Array<(sessionId: string) => void>
  setNow: (n: number) => void
  createDeferreds: Array<ReturnType<typeof deferred<string>>>
  setCreateDeferred: () => void
}

const managers: KnowledgeAgentManager[] = []

function enq(m: KnowledgeAgentManager, job: KnowledgeAdminJob): KnowledgeAdminTicket {
  return m.enqueue(job, { call: undefined, toolCallId: 'test-call' })
}

afterEach(() => {
  for (const m of managers.splice(0)) m.dispose()
  vi.useRealTimers()
})

function makeEnv(overrides: Partial<KnowledgeAgentManagerDeps> = {}): Env {
  let nowVal = 1_000
  const durables = new Map<string, FakeDurable>()
  const externalListeners: Array<(sessionId: string) => void> = []
  const createDeferreds: Array<ReturnType<typeof deferred<string>>> = []
  let sidCounter = 0
  let createMode: 'auto' | 'deferred' = 'auto'

  const createSession = vi.fn(
    async (_dir: string, _binding: KnowledgeLibrarianBinding, _title: string) => {
      if (createMode === 'deferred') {
        const d = deferred<string>()
        createDeferreds.push(d)
        return d.promise
      }
      sidCounter += 1
      return `s-${sidCounter}`
    }
  )
  const openSession = vi.fn(async (sid: string) => {
    let d = durables.get(sid)
    if (!d) {
      d = new FakeDurable(sid)
      durables.set(sid, d)
    }
    return d.asDurable()
  })
  const deps = {
    createSession,
    openSession,
    sessionExists: vi.fn((_sid: string) => true),
    signalsReady: vi.fn(async () => {}),
    isInFront: vi.fn((_sid: string) => false),
    deleteSession: vi.fn(async (_sid: string) => {}),
    onExternalDelete: vi.fn((listener: (sessionId: string) => void) => {
      externalListeners.push(listener)
    }),
    publishChanged: vi.fn(),
    idleMs: 60_000,
    now: () => nowVal,
    ...overrides
  } as Env['deps']
  const manager = new KnowledgeAgentManager(deps)
  managers.push(manager)
  return {
    manager,
    deps,
    durables,
    externalListeners,
    setNow: (n: number) => {
      nowVal = n
    },
    createDeferreds,
    setCreateDeferred: () => {
      createMode = 'deferred'
    }
  }
}

function makeJob(
  opts: {
    dir?: string
    bundle?: string
    base?: string
    baseAlias?: string
    label?: string
    folderDescriptions?: boolean
    tag?: string
    trace?: string[]
    onPrepare?: () => Promise<string> | string
    onFinish?: (
      input: KnowledgeAdminFinishInput
    ) => Promise<KnowledgeAdminJobDone> | KnowledgeAdminJobDone
  } = {}
): MockJob {
  const dir = opts.dir ?? '/kb/a'
  const tag = opts.tag ?? '1'
  const trace = opts.trace
  return {
    kind: 'submit',
    target: {
      ...(opts.bundle !== undefined ? { bundle: opts.bundle } : {}),
      dir,
      label: opts.label ?? 'project "A"',
      ...(opts.folderDescriptions !== undefined
        ? { folderDescriptions: opts.folderDescriptions }
        : {})
    },
    baseAlias: opts.baseAlias ?? 'project',
    submission: {
      base: opts.base ?? 'project',
      label: opts.label ?? 'project "A"',
      bundleDir: dir,
      content: 'content',
      submittedBy: SUBMITTER
    },
    prepare: vi.fn(async () => {
      trace?.push(`prep${tag}`)
      if (opts.onPrepare) return opts.onPrepare()
      return `prompt-${tag}`
    }),
    finish: vi.fn(async (input: KnowledgeAdminFinishInput) => {
      trace?.push(`fin${tag}`)
      if (opts.onFinish) return opts.onFinish(input)
      return { result: okResult(`done-${tag}`) }
    })
  }
}

describe('KM-01..KM-04 队列与读取契约', () => {
  it('KM-01 同库尾斜杠归一：并发 5 个只建一次会话、position 0..4、taskId 互异、建会话未完成时 listLibrarians 空、后续复用 sessionId', async () => {
    const env = makeEnv()
    let resolveCreate!: (s: string) => void
    env.deps.createSession.mockImplementation(() => new Promise<string>((r) => (resolveCreate = r)))
    const tickets = [
      enq(env.manager, makeJob({ dir: '/kb/a', tag: '0' })),
      enq(env.manager, makeJob({ dir: '/kb/a/', tag: '1' })),
      enq(env.manager, makeJob({ dir: '/kb/a///', tag: '2' })),
      enq(env.manager, makeJob({ dir: '/kb/a', tag: '3' })),
      enq(env.manager, makeJob({ dir: '/kb/a/', tag: '4' }))
    ]
    expect(tickets.map((t) => t.position)).toEqual([0, 1, 2, 3, 4])
    expect(new Set(tickets.map((t) => t.taskId)).size).toBe(5)
    await flush()
    expect(env.deps.createSession).toHaveBeenCalledTimes(1)
    expect(await env.manager.listLibrarians()).toEqual([])

    resolveCreate('s-one')
    const dones = await Promise.all(tickets.map((t) => t.done))
    for (const d of dones) expect(d.error).toBeUndefined()
    expect(env.deps.createSession).toHaveBeenCalledTimes(1)
    for (const call of env.deps.openSession.mock.calls) expect(call[0]).toBe('s-one')
  })

  it('KM-02 同库 J1/J2/J3 严格串行：J1 finish 卡住时 J2 未 prepare/submit/finish', async () => {
    const env = makeEnv()
    const trace: string[] = []
    const gate = deferred<void>()
    let activeD: FakeDurable | undefined
    env.deps.openSession.mockImplementation(async (sid: string) => {
      if (!activeD) {
        activeD = new FakeDurable(sid)
        activeD.onSubmit = async ({ prompt, callIndex }) => {
          const tag = prompt.replace('prompt-', '')
          trace.push(`sub${tag}`)
          activeD!.pushNext(STRUCT(`R${tag}`), 101 + callIndex * 10)
          return {}
        }
        activeD.agentIdentityImpl = () => ({
          profileName: 'knowledge-writer',
          kind: 'root',
          getModelConfig: () => ({ model: 'm1', provider: 'p', capabilities: {} })
        })
        env.durables.set(sid, activeD)
      }
      return activeD.asDurable()
    })
    const j1 = makeJob({
      tag: '1',
      trace,
      onFinish: async () => {
        await gate.promise
        return { result: okResult('1') }
      }
    })
    const j2 = makeJob({ tag: '2', trace })
    const j3 = makeJob({ tag: '3', trace })
    const t1 = enq(env.manager, j1)
    const t2 = enq(env.manager, j2)
    const t3 = enq(env.manager, j3)
    await flush()
    expect(trace).toEqual(['prep1', 'sub1', 'fin1'])
    expect(j2.prepare).not.toHaveBeenCalled()
    expect(j3.prepare).not.toHaveBeenCalled()

    gate.resolve()
    await Promise.all([t1.done, t2.done, t3.done])
    expect(trace).toEqual([
      'prep1',
      'sub1',
      'fin1',
      'prep2',
      'sub2',
      'fin2',
      'prep3',
      'sub3',
      'fin3'
    ])
  })

  it('KM-03 不同库互不阻塞：A submitUser 卡住时 B 全流程跑完且 sessionId 不同', async () => {
    const env = makeEnv()
    const aGate = deferred<SubmitResult>()
    env.deps.createSession.mockImplementation(async (dir: string) =>
      dir === '/kb/a' ? 's-a' : 's-b'
    )
    const cached = new Map<string, FakeDurable>()
    env.deps.openSession.mockImplementation(async (sid: string) => {
      let d = cached.get(sid)
      if (!d) {
        d = new FakeDurable(sid)
        d.onSubmit = async () => {
          if (sid === 's-a') return aGate.promise
          d!.pushNext(STRUCT('b'), 101)
          return {}
        }
        cached.set(sid, d)
      }
      return d.asDurable()
    })
    const ta = enq(env.manager, makeJob({ dir: '/kb/a', bundle: 'b-a', tag: 'a' }))
    const tb = enq(env.manager, makeJob({ dir: '/kb/b', bundle: 'b-b', tag: 'b' }))
    const doneB = await tb.done
    expect(doneB.error).toBeUndefined()
    expect(cached.get('s-b')!.submitCalls).toHaveLength(1)
    let aSettled = false
    void ta.done.then(() => {
      aSettled = true
    })
    await flush()
    expect(aSettled).toBe(false)
    const list = await env.manager.listLibrarians()
    expect(list.map((x) => x.sessionId).sort()).toEqual(['s-a', 's-b'])
    aGate.resolve({})
    await ta.done
  })

  it('KM-04 binding 回落与 folderDescriptions、source/requestId、minEntryId、上一轮不串台、跨页乱序忽略坏 next', async () => {
    const env = makeEnv()
    const sessionsArgs: unknown[][] = []
    env.deps.createSession.mockImplementation(
      async (dir: string, binding: unknown, title: string) => {
        sessionsArgs.push([dir, binding, title])
        return 's-main'
      }
    )
    const d = new FakeDurable('s-main')
    d.onSubmit = async ({ durable, callIndex }) => {
      if (callIndex === 0) durable.pushNext(STRUCT('R1'), 101)
      return {}
    }
    env.durables.set('s-main', d)
    env.deps.openSession.mockResolvedValue(d.asDurable())

    const j1 = makeJob({
      bundle: undefined,
      base: 'notes',
      baseAlias: 'notes',
      folderDescriptions: true,
      tag: '1'
    })
    const t1 = enq(env.manager, j1)
    const done1 = await t1.done
    expect(done1.error).toBeUndefined()
    expect(j1.finish.mock.calls[0][0].structured).toEqual(STRUCT('R1'))
    expect(sessionsArgs[0]).toEqual([
      '/kb/a',
      { bundle: 'notes', baseAlias: 'notes', label: 'project "A"', folderDescriptions: true },
      'Knowledge librarian'
    ])
    expect(d.entriesQueries[0].minEntryId).toBe(100)

    // 第二轮：admitted entryId = 110（上一轮 R1 在 101）；分页乱序，认最小的合法 next id
    const pages: Record<string, { items: EntryRecord[]; next?: string }> = {
      start: {
        items: [
          nextEntry(130, STRUCT('R-later')),
          nextEntry(125, STRUCT('err'), { isError: true }),
          nextEntry(124, STRUCT('other-tool'), { toolName: 'bash' }),
          {
            id: 123 as never,
            conversationId: 1 as never,
            kind: 'pi.tool-result',
            model: [
              {
                role: 'toolResult',
                toolCallId: 'a',
                toolName: 'next',
                content: [],
                details: { result: [1, 2] } as never,
                isError: false,
                timestamp: 0
              }
            ]
          } as EntryRecord
        ],
        next: 'page2' as never
      },
      page2: {
        items: [nextEntry(115, STRUCT('R-mid')), nextEntry(112, STRUCT('R-early'))]
      }
    }
    const seenMin: unknown[] = []
    d.entries = (async (query: { minEntryId?: number }, _limit: number, cursor?: string) => {
      seenMin.push(query.minEntryId)
      return pages[(cursor as unknown as string) ?? 'start']
    }) as FakeDurable['entries']

    const j2 = makeJob({
      dir: '/kb/b',
      bundle: 'projects/p1',
      base: 'project',
      folderDescriptions: false,
      tag: '2'
    })
    const t2 = enq(env.manager, j2)
    const done2 = await t2.done
    expect(done2.error).toBeUndefined()
    expect(seenMin).toEqual([110, 110])
    expect(sessionsArgs[1][1]).toEqual({
      bundle: 'projects/p1',
      baseAlias: 'project',
      label: 'project "A"'
    })
    expect(j2.finish.mock.calls[0][0].structured).toEqual(STRUCT('R-early'))

    const sub1 = d.submitCalls[0].options
    expect(sub1.source?.kind).toBe('trigger')
    expect(sub1.requestId).toBe(`kb-librarian:${t1.taskId}`)
    expect(d.submitCalls[1].options.requestId).toBe(`kb-librarian:${t2.taskId}`)
  })
})

describe('KM-05..KM-08 nudge、actor 与错误落定', () => {
  it('KM-05 首轮无 next 补 1 次 nudge：补到则无 error；补不到则只补 1 次并带 error', async () => {
    const env = makeEnv()
    const d = new FakeDurable('s-1')
    let mode: 'hit' | 'miss' = 'hit'
    let turn = 0
    d.onSubmit = async ({ durable, prompt }) => {
      expect(durable).toBe(d)
      const isFirstOfRun = turn++ % 2 === 0
      if (isFirstOfRun) return {} // 每轮的首个 submit 故意不调 next
      expect(prompt).toBe(NEXT_NUDGE_TEXT)
      if (mode === 'hit') durable.pushNext(STRUCT('after-nudge'))
      return {}
    }
    env.durables.set('s-1', d)
    env.deps.openSession.mockResolvedValue(d.asDurable())

    const t1 = enq(env.manager, makeJob({ tag: '1' }))
    expect((await t1.done).error).toBeUndefined()
    expect(d.submitCalls).toHaveLength(2)
    expect(d.submitCalls[1].options.requestId).toContain(':nudge')
    expect(d.submitCalls[1].options.source?.kind).toBe('trigger')
    expect(d.entriesQueries.at(-1)!.minEntryId).toBeGreaterThanOrEqual(110)

    mode = 'miss'
    const beforeLen = d.submitCalls.length
    const job2 = makeJob({ tag: '2' })
    job2.finish = vi.fn(async () => ({ result: okResult('should-be-overridden') }))
    const t2 = enq(env.manager, job2)
    const done2 = await t2.done
    const secondRunCalls = d.submitCalls.slice(beforeLen)
    expect(secondRunCalls).toHaveLength(2)
    expect(secondRunCalls[0].prompt).toBe('prompt-2')
    expect(secondRunCalls[1].prompt).toBe(NEXT_NUDGE_TEXT)
    expect(job2.finish.mock.calls[0][0].error).toBeTruthy()
    expect(done2.error).toBeTruthy()
  })

  it('KM-05b error / cutShort / 首轮中 closed 不补 nudge，done 带 error', async () => {
    for (const kind of ['error', 'cutShort', 'closed'] as const) {
      const env = makeEnv()
      const d = new FakeDurable('s-1')
      d.onSubmit = async ({ durable }) => {
        if (kind === 'closed') {
          durable.closed = true
          return {}
        }
        if (kind === 'error') return { error: 'model boom' }
        return { cutShort: 'aborted' }
      }
      env.durables.set('s-1', d)
      env.deps.openSession.mockResolvedValue(d.asDurable())
      const job = makeJob()
      job.finish = vi.fn(async () => ({ result: okResult('must-not-look-successful') }))
      const t = enq(env.manager, job)
      const done = await t.done
      expect(d.submitCalls).toHaveLength(1)
      expect(done.error).toBeTruthy()
      if (kind === 'error') expect(done.error).toContain('model boom')
      if (kind === 'cutShort') expect(done.error).toMatch(/cut short.*aborted/i)
    }
  })

  it('KM-06 adminActor 取 agentIdentity：正常 m-x、抛错 unknown、身份缺省 unknown，都不是提交者', async () => {
    for (const mode of ['ok', 'throw', 'missing'] as const) {
      const env = makeEnv()
      const d = new FakeDurable('s-1')
      d.onSubmit = async ({ durable }) => {
        durable.pushNext(STRUCT('r'), 101)
        return {}
      }
      if (mode === 'ok') {
        d.agentIdentityImpl = () => ({
          profileName: 'knowledge-writer',
          kind: 'root',
          getModelConfig: () => ({ provider: 'p', model: 'm-x', capabilities: {} })
        })
      } else if (mode === 'throw') {
        d.agentIdentityImpl = () => ({
          profileName: 'knowledge-writer',
          kind: 'root',
          getModelConfig: () => {
            throw new Error('no model')
          }
        })
      } else {
        d.agentIdentityImpl = () => undefined
      }
      env.durables.set('s-1', d)
      env.deps.openSession.mockResolvedValue(d.asDurable())
      const job = makeJob()
      await enq(env.manager, job).done
      const actor = job.finish.mock.calls[0][0].adminActor
      if (mode === 'ok') expect(actor).toBe('shuvix-knowledge-writer/m-x')
      else expect(actor).toBe('shuvix-knowledge-writer/unknown')
      expect(actor).not.toBe(SUBMITTER)
    }
  })

  it('KM-07 prepare/submit/finish 失败与 createSession 首次 reject 全部 resolve {error}，后续任务照常', async () => {
    for (const kind of ['prepare', 'submitReject', 'submitError', 'finishReject'] as const) {
      const env = makeEnv()
      const d = new FakeDurable('s-1')
      let count = 0
      d.onSubmit = async ({ durable, callIndex }) => {
        if (callIndex >= 2) return {}
        count += 1
        if (kind === 'submitReject' && count === 1) throw new Error('submit blew up')
        if (kind === 'submitError' && count === 1) return { error: 'turn failed' }
        durable.pushNext(STRUCT('ok'), 100 + callIndex * 10 + 1)
        return {}
      }
      env.durables.set('s-1', d)
      env.deps.openSession.mockResolvedValue(d.asDurable())
      const j1 = makeJob({
        tag: 'bad',
        onPrepare: () => {
          if (kind === 'prepare') throw new Error('prepare blew up')
          return 'prompt-bad'
        },
        onFinish: async () => {
          if (kind === 'finishReject') throw new Error('finish blew up')
          return { result: okResult('ok') }
        }
      })
      const r1 = await enq(env.manager, j1).done.then(
        (v) => ({ ok: true as const, v }),
        (e) => ({ ok: false as const, e })
      )
      expect(r1.ok).toBe(true)
      if (r1.ok) expect(r1.v.error).toBeTruthy()
      const good = makeJob({ tag: 'good' })
      const r2 = await enq(env.manager, good).done
      expect(r2.error).toBeUndefined()
      expect(good.finish).toHaveBeenCalled()
    }

    // createSession 首次 reject：重试建会话成功
    const env = makeEnv()
    let n = 0
    env.deps.createSession.mockImplementation(async () => {
      n += 1
      if (n === 1) throw new Error('no session slot')
      return 's-retry'
    })
    const first = await enq(env.manager, makeJob()).done
    expect(first.error).toContain('no session slot')
    const second = await enq(env.manager, makeJob()).done
    expect(second.error).toBeUndefined()
    expect(env.deps.createSession).toHaveBeenCalledTimes(2)
  })

  it('KM-08 不调 durable 的 notify/writeNotice/requestUserInput，变更经 publishChanged', async () => {
    vi.useFakeTimers()
    const env = makeEnv()
    const d = new FakeDurable('s-1')
    d.onSubmit = async ({ durable }) => {
      durable.pushNext(STRUCT('r'), 101)
      return {}
    }
    env.durables.set('s-1', d)
    env.deps.openSession.mockResolvedValue(d.asDurable())
    await enq(env.manager, makeJob()).done
    await vi.advanceTimersByTimeAsync(120)
    await flush()
    expect(d.notify).not.toHaveBeenCalled()
    expect(d.writeNotice).not.toHaveBeenCalled()
    expect(d.requestUserInput).not.toHaveBeenCalled()
    expect(env.deps.publishChanged).toHaveBeenCalled()
  })
})

describe('KM-09..KM-12 摘要、空闲回收、外部删除与 dispose', () => {
  it('KM-09 listLibrarians 过滤、排序、busy/queued、title、updatedAt，只经 sessionExists 不查全表', async () => {
    const env = makeEnv()
    const exists = new Map<string, boolean>()
    env.deps.sessionExists.mockImplementation((sid: string) => exists.get(sid) !== false)
    const gates = new Map<string, ReturnType<typeof deferred<SubmitResult>>>()
    const made: string[] = []
    env.deps.createSession.mockImplementation(async (_dir, _b, title) => {
      expect(title).toBe('Knowledge librarian')
      const sid = `s-${made.length + 1}`
      made.push(sid)
      return sid
    })
    env.deps.openSession.mockImplementation(async (sid: string) => {
      const d = new FakeDurable(sid)
      d.onSubmit = async ({ durable }) => {
        const g = gates.get(sid)
        if (g) return g.promise
        durable.pushNext(STRUCT('r'), 101)
        return {}
      }
      env.durables.set(sid, d)
      return d.asDurable()
    })

    env.setNow(1000)
    const tz = enq(env.manager, makeJob({ dir: '/kb/z', bundle: 'z-bundle', label: 'Z' }))
    const ga = deferred<SubmitResult>()
    gates.set('s-2', ga)
    const ta1 = enq(env.manager, makeJob({ dir: '/kb/a', bundle: 'a-bundle', tag: '1' }))
    await flush()
    const ta2 = enq(env.manager, makeJob({ dir: '/kb/a', bundle: 'a-bundle', tag: '2' }))
    const ta3 = enq(env.manager, makeJob({ dir: '/kb/a', bundle: 'a-bundle', tag: '3' }))
    await flush()
    await flush()

    env.setNow(2000)
    let list = await env.manager.listLibrarians()
    expect(list.map((x) => x.bundle)).toEqual(['a-bundle', 'z-bundle'])
    const aRow = list.find((x) => x.bundle === 'a-bundle')!
    expect(aRow).toMatchObject({
      sessionId: 's-2',
      busy: true,
      queued: 2,
      title: 'Knowledge librarian'
    })
    expect(aRow.updatedAt).toBe(1000)
    expect(typeof aRow.updatedAt).toBe('number')

    exists.set('s-2', false)
    list = await env.manager.listLibrarians()
    expect(list.map((x) => x.sessionId)).toEqual(['s-1'])
    exists.set('s-2', true)

    ga.resolve({})
    await ta1.done
    await Promise.all([ta2.done, ta3.done, tz.done])
    await flush()
    list = await env.manager.listLibrarians()
    const doneA = list.find((x) => x.bundle === 'a-bundle')!
    expect(doneA).toMatchObject({ busy: false, queued: 0 })
    expect(doneA.updatedAt).toBeGreaterThan(1000)
    expect(env.deps.sessionExists).toHaveBeenCalled()
    expect(sessionRecordsSpies.findAll).not.toHaveBeenCalled()
    expect(sessionRecordsSpies.findById).not.toHaveBeenCalled()
  })

  it('KM-10 空闲回收：isInFront true 顺延不删；false 到点删一次且摘要立即空；sessionExists false 不删但移除；delete reject 无 unhandled', async () => {
    vi.useFakeTimers()
    const env = makeEnv({ idleMs: 1000 })
    const d = new FakeDurable('s-1')
    d.onSubmit = async ({ durable }) => {
      durable.pushNext(STRUCT('r'), 101)
      return {}
    }
    env.durables.set('s-1', d)
    env.deps.openSession.mockResolvedValue(d.asDurable())
    await enq(env.manager, makeJob()).done
    await flush()

    env.deps.isInFront.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(env.deps.deleteSession).not.toHaveBeenCalled()
    expect(await env.manager.listLibrarians()).toHaveLength(1)

    env.deps.isInFront.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(env.deps.deleteSession).toHaveBeenCalledTimes(1)
    expect(env.deps.deleteSession).toHaveBeenCalledWith('s-1')
    expect(await env.manager.listLibrarians()).toEqual([])

    // sessionExists false 分支
    const e2 = makeEnv({ idleMs: 1000 })
    await enq(e2.manager, makeJob()).done
    await flush()
    e2.deps.sessionExists.mockReturnValue(false)
    e2.deps.isInFront.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(e2.deps.deleteSession).not.toHaveBeenCalled()
    expect(await e2.manager.listLibrarians()).toEqual([])

    // deleteSession reject 不冒 unhandled
    const e3 = makeEnv({ idleMs: 1000 })
    e3.deps.deleteSession.mockRejectedValue(new Error('already gone'))
    await enq(e3.manager, makeJob()).done
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(e3.deps.deleteSession).toHaveBeenCalledTimes(1)
    expect(await e3.manager.listLibrarians()).toEqual([])
  })

  it('KM-11 外部删除：立即从摘要消失、J2 取消不 prepare、J3 等同 key 旧泵含 finish 收尾完才跑且用新 session；B 与无关删除不受影响', async () => {
    const env = makeEnv()
    let sidN = 0
    env.deps.createSession.mockImplementation(async (dir: string) => {
      sidN += 1
      return dir.startsWith('/kb/b') ? `s-b-${sidN}` : `s-a-${sidN}`
    })
    const dA1 = new FakeDurable('s-a-1')
    const submitGate = deferred<SubmitResult>()
    const finishGate = deferred<void>()
    let a2Runs = 0
    dA1.onSubmit = async ({ durable, callIndex }) => {
      if (callIndex === 0) {
        await submitGate.promise
        durable.pushNext(STRUCT('j1'), 101)
        return {}
      }
      a2Runs += 1
      return {}
    }
    const j1FinishStarted = deferred<void>()
    const j1 = makeJob({
      tag: 'j1',
      onFinish: async () => {
        j1FinishStarted.resolve()
        await finishGate.promise
        return { result: okResult('j1') }
      }
    })
    j1.finish = vi.fn(j1.finish)
    const j2 = makeJob({ tag: 'j2' })

    const allDurables = new Map<string, FakeDurable>()
    allDurables.set('s-a-1', dA1)
    env.deps.openSession.mockImplementation(async (sid: string) => {
      let d = allDurables.get(sid)
      if (!d) {
        d = new FakeDurable(sid)
        d.onSubmit = async ({ durable }) => {
          durable.pushNext(STRUCT('new'), 101)
          return {}
        }
        allDurables.set(sid, d)
      }
      return d.asDurable()
    })

    const t1 = enq(env.manager, j1)
    const t2 = enq(env.manager, j2)
    await flush()
    expect(dA1.submitCalls).toHaveLength(1)
    expect(env.externalListeners.length).toBe(1)
    const externalDelete = env.externalListeners[0]

    // 无关 sessionId 不误伤
    externalDelete('s-someone-else')
    expect(await env.manager.listLibrarians()).toHaveLength(1)

    externalDelete('s-a-1')
    expect(await env.manager.listLibrarians()).toEqual([])
    const j2Done = await t2.done
    expect(j2Done.error).toBeTruthy()
    expect(j2.prepare).not.toHaveBeenCalled()

    // B 库不受影响
    const tb = enq(env.manager, makeJob({ dir: '/kb/b', bundle: 'b-b' }))
    expect((await tb.done).error).toBeUndefined()

    // 马上往同 dir 投 J3：旧 J1 仍卡着，createSession 不为 J3 建第二个会话
    const j3 = makeJob({ dir: '/kb/a/', tag: 'j3' })
    const t3 = enq(env.manager, j3)
    await flush()
    expect(env.deps.createSession).toHaveBeenCalledTimes(2) // A1 + B
    expect(j3.prepare).not.toHaveBeenCalled()

    // 放行 J1 的 submitUser，但 finish 仍卡住 —— J3 照样不能开跑
    submitGate.resolve({})
    await j1FinishStarted.promise
    await flush()
    expect(j3.prepare).not.toHaveBeenCalled()
    expect(env.deps.createSession).toHaveBeenCalledTimes(2)

    finishGate.resolve()
    const [done1, done3] = await Promise.all([t1.done, t3.done])
    expect(done1.error).toBeUndefined()
    expect(done3.error).toBeUndefined()
    expect(env.deps.createSession).toHaveBeenCalledTimes(3)
    expect(j3.prepare).toHaveBeenCalledTimes(1)
    const list = await env.manager.listLibrarians()
    expect(list.map((x) => x.bundle).sort()).toEqual(['b-b', 'project'].sort())
    expect(list.some((x) => x.sessionId === 's-a-3')).toBe(true)
    void a2Runs
  })

  it('KM-12 dispose：排队 J2 error resolve 不 prepare；在途 createSession 放行后孤儿 session 被 deleteSession 且无 submitUser；之后再 enqueue 不建会话', async () => {
    const env = makeEnv()
    const d = new FakeDurable('s-1')
    const gate = deferred<SubmitResult>()
    d.onSubmit = async () => gate.promise
    env.durables.set('s-1', d)
    env.deps.openSession.mockResolvedValue(d.asDurable())
    const j1 = makeJob({ tag: '1' })
    const j2 = makeJob({ tag: '2' })
    const t1 = enq(env.manager, j1)
    const t2 = enq(env.manager, j2)
    await flush()
    expect(d.submitCalls).toHaveLength(1)
    env.manager.dispose()
    const d2 = await t2.done
    expect(d2.error).toBeTruthy()
    expect(j2.prepare).not.toHaveBeenCalled()
    gate.resolve({})
    await t1.done

    const createCount = env.deps.createSession.mock.calls.length
    const after = await enq(env.manager, makeJob()).done
    expect(after.error).toBeTruthy()
    expect(env.deps.createSession).toHaveBeenCalledTimes(createCount)

    // createSession 在途时 dispose：孤儿清理、不 submitUser、J1 done error resolve
    const e2 = makeEnv()
    e2.setCreateDeferred()
    const t = enq(e2.manager, makeJob())
    await flush()
    expect(e2.deps.createSession).toHaveBeenCalledTimes(1)
    e2.manager.dispose()
    e2.createDeferreds[0].resolve('orphan-sid')
    const td = await t.done.then(
      (v) => ({ ok: true as const, v }),
      (e) => ({ ok: false as const, e })
    )
    expect(td.ok).toBe(true)
    if (td.ok) expect(td.v.error).toBeTruthy()
    await flush()
    expect(e2.deps.deleteSession).toHaveBeenCalledWith('orphan-sid')
    for (const d of e2.durables.values()) expect(d.submitCalls).toHaveLength(0)
  })
})
