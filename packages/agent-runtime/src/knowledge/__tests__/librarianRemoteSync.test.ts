import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import * as git from 'isomorphic-git'
import type { EntryRecord, UserInput } from '@earendil-works/pi-durable'
import type { DurableSession } from '../../durable/durableSession'
import type { SessionHost } from '../../durable/sessionHost'
import type { GitEnv } from '../../git/env'
import type { KnowledgeAdminJob } from '../knowledgeTool'
import { KnowledgeAgentManager } from '../librarianManager'
import {
  buildLibrarianRemoteStatusNote,
  installLibrarianRemoteSync,
  pushLibrarianRemoteOnce,
  type LibrarianRemoteSyncPorts
} from '../remoteSync'

vi.mock('isomorphic-git', async (importOriginal) => {
  const mod = await importOriginal<typeof import('isomorphic-git')>()
  return {
    ...mod,
    getConfig: vi.fn(),
    currentBranch: vi.fn(),
    resolveRef: vi.fn(),
    getRemoteInfo: vi.fn(),
    push: vi.fn()
  }
})

type LooseAsyncMock = Mock<(...args: never[]) => Promise<unknown>>

const gitMock = {
  getConfig: git.getConfig as unknown as LooseAsyncMock,
  currentBranch: git.currentBranch as unknown as LooseAsyncMock,
  resolveRef: git.resolveRef as unknown as LooseAsyncMock,
  getRemoteInfo: git.getRemoteInfo as unknown as LooseAsyncMock,
  push: git.push as unknown as LooseAsyncMock
}

const ORIGIN = 'https://user:topsecret@host/r.git'
const OID = '1234567890abcdef1234567890abcdef12345678'
const DIR = '/kb/notes'
const SESSION_ID = 'librarian-s1'

interface TestPorts extends LibrarianRemoteSyncPorts {
  flushCommits: Mock<() => Promise<void>>
  httpFor: Mock<(dir: string) => Promise<never>>
  log: Mock<(level: 'info' | 'warn', message: string) => void>
}

function makePorts(overrides: Partial<LibrarianRemoteSyncPorts> = {}): TestPorts {
  const ports = {
    gitEnvFor: vi.fn((dir: string) => ({ fs: {}, dir }) as unknown as GitEnv),
    httpFor: vi.fn(async (_dir: string) => ({}) as never),
    flushCommits: vi.fn(async () => undefined),
    log: vi.fn((_level: 'info' | 'warn', _message: string) => undefined),
    ...overrides
  }
  return ports as unknown as TestPorts
}

function makeJob(trace: string[], tag: string, dir = DIR): KnowledgeAdminJob {
  return {
    kind: 'submit',
    submission: { base: 'notes' },
    target: { dir, label: dir, bundle: 'notes' },
    baseAlias: 'notes',
    prepare: async () => `prompt-${tag}`,
    finish: async () => {
      trace.push(`finish${tag}`)
      return {}
    }
  } as unknown as KnowledgeAdminJob
}

function nextEntry(id: number, value: unknown): EntryRecord {
  return {
    id: id as never,
    conversationId: 1 as never,
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: `tc-${id}`,
        toolName: 'next',
        content: [{ type: 'text', text: 'done' }],
        details: { result: value } as never,
        isError: false,
        timestamp: 0
      }
    ]
  } as EntryRecord
}

interface FakeDurableBundle {
  durable: DurableSession
  raw: {
    submitUser: ReturnType<typeof vi.fn>
    otherMethod: () => unknown
    marker: string
  }
}

function createFakeDurable(trace?: string[]): FakeDurableBundle {
  const entries: EntryRecord[] = []
  let nextId = 100
  const raw = {
    marker: 'raw-this',
    otherMethod(): unknown {
      return this.marker
    },
    submitUser: vi.fn(
      async (
        _content: unknown,
        options?: { onAdmitted?: (info: { entryId?: number }) => void }
      ) => {
        trace?.push('submit')
        const id = nextId++
        entries.push(nextEntry(id, { ok: true, report: 'done' }))
        options?.onAdmitted?.({ entryId: id })
        return {}
      }
    )
  }
  const fake = {
    ...raw,
    closed: false,
    currentConversation: async () => ({
      id: 1,
      entries: async (query: { minEntryId?: number }) => ({
        items: entries.filter((e) => Number(e.id) >= (query.minEntryId ?? 0))
      })
    }),
    agentIdentity: () => ({ getModelConfig: () => ({ model: 'fake-model' }) })
  }
  const durable = new Proxy(fake, {
    get(target, prop, receiver) {
      if (prop === 'submitUser') return raw.submitUser
      const v = Reflect.get(target, prop, receiver)
      return typeof v === 'function' ? v.bind(raw) : v
    }
  }) as unknown as DurableSession
  return { durable, raw }
}

function makeHost(durable: DurableSession): { host: SessionHost; open: ReturnType<typeof vi.fn> } {
  const open = vi.fn(async (_sessionId: string) => durable)
  return { host: { open } as unknown as SessionHost, open }
}

describe('librarianRemoteSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    gitMock.getConfig.mockResolvedValue(ORIGIN)
    gitMock.currentBranch.mockResolvedValue('main')
    gitMock.resolveRef.mockResolvedValue(OID)
    gitMock.getRemoteInfo.mockResolvedValue({ heads: { 'refs/heads/main': OID }, HEAD: OID })
    gitMock.push.mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('LS-01 returns empty note without checking remote when origin URL is missing or getConfig rejects', async () => {
    for (const mode of ['undefined', 'empty', 'reject'] as const) {
      gitMock.getConfig.mockReset()
      if (mode === 'undefined') gitMock.getConfig.mockResolvedValue(undefined)
      if (mode === 'empty') gitMock.getConfig.mockResolvedValue('')
      if (mode === 'reject') gitMock.getConfig.mockRejectedValue(new Error('no git config'))
      const ports = makePorts()
      expect(await buildLibrarianRemoteStatusNote(ports, DIR)).toBe('')
      expect(gitMock.getRemoteInfo).not.toHaveBeenCalled()
      expect(ports.httpFor).not.toHaveBeenCalled()
    }
  })

  it('LS-02 includes masked URL, branch, short oid, in-sync status and Instructions', async () => {
    const note = await buildLibrarianRemoteStatusNote(makePorts(), DIR)
    expect(note.startsWith('<remote_status ')).toBe(true)
    expect(note).toContain('</remote_status>')
    expect(note).toContain('https://user:***@host/r.git')
    expect(note).not.toContain('topsecret')
    expect(note).toContain("branch 'main'")
    expect(note).toContain(OID.slice(0, 12))
    expect(note).toContain('in sync by ref')
    expect(note).toContain('Instructions')
  })

  it('LS-03 reports differing remote oid or missing remote branch without throwing', async () => {
    gitMock.getRemoteInfo.mockResolvedValueOnce({
      heads: { 'refs/heads/main': 'f'.repeat(40) },
      HEAD: OID
    })
    const differs = await buildLibrarianRemoteStatusNote(makePorts(), DIR)
    expect(differs).toContain('DIFFERS from local HEAD')

    gitMock.getRemoteInfo.mockResolvedValueOnce({ heads: {}, HEAD: OID })
    const missing = await buildLibrarianRemoteStatusNote(makePorts(), DIR)
    expect(missing).toContain('not found on remote')
    expect(missing).toContain('default HEAD=')
  })

  it('LS-04 resolves with masked non-blocking error note when getRemoteInfo rejects', async () => {
    gitMock.getRemoteInfo.mockRejectedValueOnce(
      new Error('connect fail https://u:secretpass@h/r.git denied')
    )
    const note = await buildLibrarianRemoteStatusNote(makePorts(), DIR)
    expect(note).toContain('remote check unavailable (non-blocking)')
    expect(note).not.toContain('secretpass')
    expect(note).toContain('***')
    expect(note).toContain('Instructions')
  })

  it('LS-05 resolves timeout note after 10000ms under fake timers', async () => {
    vi.useFakeTimers()
    try {
      gitMock.getRemoteInfo.mockReturnValueOnce(new Promise(() => {}))
      const pending = buildLibrarianRemoteStatusNote(makePorts(), DIR)
      await vi.advanceTimersByTimeAsync(10000)
      const note = await pending
      expect(note).toContain('timed out after 10000ms')
      expect(note).toContain('remote check unavailable (non-blocking)')
    } finally {
      vi.useRealTimers()
    }
  })

  it('LS-06 pushLibrarianRemoteOnce flushes, skips missing origin, and swallows push/http errors into info logs', async () => {
    const p1 = makePorts()
    p1.flushCommits.mockRejectedValueOnce(new Error('flush broke'))
    await expect(pushLibrarianRemoteOnce(p1, DIR)).resolves.toBeUndefined()
    expect(p1.flushCommits).toHaveBeenCalledTimes(1)
    expect(gitMock.push).toHaveBeenCalledTimes(1)
    expect(p1.log).toHaveBeenCalledWith('info', expect.stringContaining('flush'))

    vi.clearAllMocks()
    gitMock.getConfig.mockResolvedValue(undefined)
    const p2 = makePorts()
    await expect(pushLibrarianRemoteOnce(p2, DIR)).resolves.toBeUndefined()
    expect(gitMock.push).not.toHaveBeenCalled()

    vi.clearAllMocks()
    gitMock.getConfig.mockResolvedValue(ORIGIN)
    gitMock.currentBranch.mockResolvedValue('main')
    gitMock.push.mockResolvedValue({ ok: false, error: 'network' })
    const p3 = makePorts()
    await expect(pushLibrarianRemoteOnce(p3, DIR)).resolves.toBeUndefined()
    expect(p3.log).toHaveBeenCalledWith('info', expect.stringContaining('network'))

    vi.clearAllMocks()
    gitMock.getConfig.mockResolvedValue(ORIGIN)
    const p4 = makePorts()
    p4.httpFor.mockRejectedValue(new Error('http unavailable'))
    await expect(pushLibrarianRemoteOnce(p4, DIR)).resolves.toBeUndefined()
    expect(gitMock.push).not.toHaveBeenCalled()
    expect(p4.log).toHaveBeenCalledWith('info', expect.stringContaining('remote push'))
  })

  it('LS-07 calls afterTaskFinish once after each job.finish before resolving done', async () => {
    const trace: string[] = []
    const { durable } = createFakeDurable()
    let hookCalls = 0
    const afterTaskFinish = vi.fn(async (_sessionId: string, _bundleDir: string) => {
      hookCalls += 1
      trace.push(`hook${hookCalls}`)
    })
    const manager = new KnowledgeAgentManager({
      createSession: async () => SESSION_ID,
      openSession: async () => durable,
      sessionExists: () => true,
      signalsReady: async () => undefined,
      afterTaskFinish
    })
    try {
      const t1 = manager.enqueue(makeJob(trace, '1'), { call: undefined, toolCallId: '1' })
      const t2 = manager.enqueue(makeJob(trace, '2'), { call: undefined, toolCallId: '2' })
      const [d1, d2] = await Promise.all([t1.done, t2.done])
      expect(d1).toEqual({})
      expect(d2).toEqual({})
      expect(trace).toEqual(['finish1', 'hook1', 'finish2', 'hook2'])
      expect(afterTaskFinish).toHaveBeenCalledTimes(2)
      expect(afterTaskFinish).toHaveBeenNthCalledWith(1, SESSION_ID, DIR)
      expect(afterTaskFinish).toHaveBeenNthCalledWith(2, SESSION_ID, DIR)
    } finally {
      manager.dispose()
    }
  })

  it('LS-08 swallows afterTaskFinish rejection with info log and completes both tasks', async () => {
    const trace: string[] = []
    const { durable } = createFakeDurable()
    const afterTaskFinish = vi
      .fn<(sessionId: string, bundleDir: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('push network down'))
      .mockResolvedValueOnce(undefined)
    const log = vi.fn()
    const manager = new KnowledgeAgentManager({
      createSession: async () => SESSION_ID,
      openSession: async () => durable,
      sessionExists: () => true,
      signalsReady: async () => undefined,
      afterTaskFinish,
      log
    })
    try {
      const t1 = manager.enqueue(makeJob(trace, '1'), { call: undefined, toolCallId: '1' })
      const t2 = manager.enqueue(makeJob(trace, '2'), { call: undefined, toolCallId: '2' })
      const results = await Promise.all([t1.done, t2.done])
      expect(results).toEqual([{}, {}])
      expect(afterTaskFinish).toHaveBeenCalledTimes(2)
      expect(log).toHaveBeenCalledWith(
        'info',
        expect.stringContaining('afterTaskFinish hook failed silently')
      )
    } finally {
      manager.dispose()
    }
  })

  it('LS-09 leaves ordinary sessions untouched and appends note block to admin array content without mutation', async () => {
    const { durable } = createFakeDurable()
    const { host } = makeHost(durable)
    const ports = makePorts()
    const resolver = {
      resolveLibrarianDir: (sid: string) => (sid === 'admin' ? DIR : undefined),
      ports
    }
    const wrapped = installLibrarianRemoteSync(host, resolver)
    const normal = await wrapped.open('normal')
    expect(normal).toBe(durable)
    await normal.submitUser('plain', { requestId: 'user-normal' })
    expect(ports.flushCommits).not.toHaveBeenCalled()
    expect(gitMock.push).not.toHaveBeenCalled()

    const admin = await wrapped.open('admin')
    const input: UserInput = [{ type: 'text', text: 'hello' }]
    await admin.submitUser(input, { requestId: 'user-arr' })
    expect(portsSubmitCalls(durable)[0]?.[0]).toBe('plain')
    const sent = portsSubmitCalls(durable)[1]?.[0] as unknown[]
    expect(sent).toHaveLength(2)
    expect(sent[0]).toEqual({ type: 'text', text: 'hello' })
    expect(sent[1]).toMatchObject({ type: 'text', text: expect.stringContaining('<remote_status') })
    expect(input).toHaveLength(1)
  })

  it('LS-10 appends note after blank line to string content and skips note/remote lookup for nudge', async () => {
    const { durable, raw } = createFakeDurable()
    const { host } = makeHost(durable)
    const wrapped = installLibrarianRemoteSync(host, {
      resolveLibrarianDir: () => DIR,
      ports: makePorts()
    })
    const proxy = await wrapped.open('admin')
    await proxy.submitUser('原文', { requestId: 'user-1' })
    const firstContent = (raw.submitUser.mock.calls[0]?.[0] ?? '') as string
    expect(firstContent.startsWith('原文\n\n<remote_status')).toBe(true)

    const cfgCallsBefore = gitMock.getConfig.mock.calls.length
    const infoCallsBefore = gitMock.getRemoteInfo.mock.calls.length
    await proxy.submitUser('keep-nudge', { requestId: 'kb-librarian:t1:nudge' })
    expect(raw.submitUser.mock.calls[1]?.[0]).toBe('keep-nudge')
    expect(gitMock.getConfig.mock.calls.length).toBe(cfgCallsBefore)
    expect(gitMock.getRemoteInfo.mock.calls.length).toBe(infoCallsBefore)
  })

  it('LS-11 appends note for kb-librarian requestId without flushCommits or git.push', async () => {
    const { durable } = createFakeDurable()
    const { host } = makeHost(durable)
    const ports = makePorts()
    const wrapped = installLibrarianRemoteSync(host, {
      resolveLibrarianDir: () => DIR,
      ports
    })
    const proxy = await wrapped.open('admin')
    await proxy.submitUser('job prompt', { requestId: 'kb-librarian:task-1' })
    expect(String(portsSubmitCalls(durable)[0]?.[0])).toContain('<remote_status')
    expect(ports.flushCommits).not.toHaveBeenCalled()
    expect(gitMock.push).not.toHaveBeenCalled()
  })

  it('LS-12 pushes after manual/anon submit in submit->flush->push order and handles submit/http failures', async () => {
    const trace: string[] = []
    const { durable, raw } = createFakeDurable(trace)
    const { host } = makeHost(durable)
    const ports = makePorts()
    ports.flushCommits.mockImplementation(async () => {
      trace.push('flush')
    })
    gitMock.push.mockImplementation(async () => {
      trace.push('push')
      return { ok: true }
    })
    const wrapped = installLibrarianRemoteSync(host, {
      resolveLibrarianDir: () => DIR,
      ports
    })
    const proxy = await wrapped.open('admin')
    await proxy.submitUser('manual', { requestId: 'user-1' })
    expect(trace).toEqual(['submit', 'flush', 'push'])

    trace.length = 0
    await proxy.submitUser('anon')
    expect(trace).toEqual(['submit', 'flush', 'push'])

    trace.length = 0
    gitMock.push.mockClear()
    raw.submitUser.mockRejectedValueOnce(new Error('submit rejected'))
    await expect(proxy.submitUser('fail', { requestId: 'user-2' })).rejects.toThrow(
      'submit rejected'
    )
    expect(gitMock.push).not.toHaveBeenCalled()

    ports.httpFor.mockRejectedValue(new Error('net down'))
    await expect(proxy.submitUser('ok', { requestId: 'user-3' })).resolves.toBeDefined()
  })

  it('LS-13 caches durable proxy per underlying durable, binds methods to target and is idempotent on host', async () => {
    const { durable } = createFakeDurable()
    const { host } = makeHost(durable)
    const ports = makePorts()
    const resolver = { resolveLibrarianDir: () => DIR, ports }
    const wrapped = installLibrarianRemoteSync(host, resolver)
    const p1 = await wrapped.open('admin')
    const p2 = await wrapped.open('admin')
    expect(p1).toBe(p2)
    await p1.submitUser('hello', { requestId: 'same-req' })
    await p2.submitUser('hello', { requestId: 'same-req' })
    for (const call of portsSubmitCalls(durable)) {
      expect(String(call[0]).split('<remote_status').length - 1).toBe(1)
    }
    expect(gitMock.getRemoteInfo).toHaveBeenCalledTimes(1)
    const other = (p1 as unknown as { otherMethod(): unknown }).otherMethod()
    expect(other).toBe('raw-this')
    expect(installLibrarianRemoteSync(wrapped, resolver)).toBe(wrapped)
  })

  it('LS-14 returns same cached host wrapper on repeated install of the same raw host without double notes', async () => {
    const { durable } = createFakeDurable()
    const { host } = makeHost(durable)
    const w1 = installLibrarianRemoteSync(host, {
      resolveLibrarianDir: () => DIR,
      ports: makePorts()
    })
    const w2 = installLibrarianRemoteSync(host, {
      resolveLibrarianDir: () => DIR,
      ports: makePorts()
    })
    expect(w2).toBe(w1)
    const sA = await w1.open('admin')
    const sB = await w2.open('admin')
    await sA.submitUser('a', { requestId: 'req-a' })
    await sB.submitUser('b', { requestId: 'req-b' })
    for (const call of portsSubmitCalls(durable)) {
      expect(String(call[0]).split('<remote_status').length - 1).toBe(1)
    }
  })
})

function portsSubmitCalls(durable: DurableSession): unknown[][] {
  const fake = durable as unknown as { submitUser: { mock: { calls: unknown[][] } } }
  return fake.submitUser.mock.calls
}
