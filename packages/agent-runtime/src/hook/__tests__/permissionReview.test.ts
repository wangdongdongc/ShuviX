/**
 * 跨端共享的询问点自动审查服务（hook/permissionReview.ts）纯单测。
 * 纯 TS 对象 + vi.fn，不引 node:fs / Electron，不 mock 桌面模块。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PermissionVerdict } from '@shuvix/chat-protocol/types/permissionReview'
import { clearReviewState, clearSessionDecisions, recordDecision } from '@shuvix/agent-runtime'
import type { PermissionRequestEvent, SecurityDecisionRecord } from '../../security/types'
import type { HookBinding } from '../hookFile'
import {
  agentsBoundToTrigger,
  createPermissionReviewService,
  type PermissionReviewDeps,
  type ReviewTranscriptItem
} from '../permissionReview'
import { deferred, entryOf, fileOf } from './harness'

const verdict = (decision: PermissionVerdict['decision']): PermissionVerdict => ({
  decision,
  risk: 'low',
  summary: 's',
  reason: 'r'
})

let seq = 0
const createdSids = new Set<string>()
function sidOf(label = 's'): string {
  const sid = `pr-${label}-${process.pid}-${seq++}`
  createdSids.add(sid)
  return sid
}

afterEach(() => {
  for (const sid of createdSids) {
    clearSessionDecisions(sid)
    clearReviewState(sid)
  }
  createdSids.clear()
})

type SubjectOverride = Partial<PermissionRequestEvent['request']['subject']>

function makeEvent(
  sid: string,
  over: Omit<Partial<PermissionRequestEvent>, 'request' | 'decision'> & {
    subject?: SubjectOverride
    request?: Partial<PermissionRequestEvent['request']>
    decision?: Partial<PermissionRequestEvent['decision']>
  } = {}
): PermissionRequestEvent {
  const { subject, request, decision, ...rest } = over
  return {
    request: {
      subject: {
        kind: 'agent',
        sessionId: sid,
        profileName: 'work',
        agentKind: 'root',
        ...subject
      },
      action: 'execute',
      object: { type: 'command', command: 'ls', channel: 'ssh' },
      environment: { host: 'ios', platform: 'linux', workspaceDir: '/ws' },
      ...request
    },
    decision: {
      effect: 'ask',
      tier: 'ask',
      matched: ['ask-on-command#0'],
      winning: 'ask-on-command#0',
      prompt: { text: 'risky', rules: ['ask-on-command#0'], policies: ['AskOnCommand'] },
      ...decision
    },
    toolCallId: 'tc-1',
    command: 'ls',
    ...rest
  } as PermissionRequestEvent
}

function makeDeps(overrides: Partial<PermissionReviewDeps> = {}): PermissionReviewDeps & {
  reviewerAgentNames: ReturnType<typeof vi.fn>
  readTranscript: ReturnType<typeof vi.fn>
  parentSessionIdOf: ReturnType<typeof vi.fn>
  decide: ReturnType<typeof vi.fn>
  logger: { warn: ReturnType<typeof vi.fn> }
} {
  return {
    reviewerAgentNames: vi.fn(() => new Set(['permission-reviewer'])),
    readTranscript: vi.fn(async () => [] as ReviewTranscriptItem[]),
    parentSessionIdOf: vi.fn(() => null),
    decide: vi.fn(async () => ({ result: verdict('allow'), hook: 'auto-review' })),
    logger: { warn: vi.fn() },
    ...overrides
  } as PermissionReviewDeps & {
    reviewerAgentNames: ReturnType<typeof vi.fn>
    readTranscript: ReturnType<typeof vi.fn>
    parentSessionIdOf: ReturnType<typeof vi.fn>
    decide: ReturnType<typeof vi.fn>
    logger: { warn: ReturnType<typeof vi.fn> }
  }
}

function binding(trigger: HookBinding['trigger']): HookBinding {
  return { trigger }
}

describe('permissionReview · agentsBoundToTrigger', () => {
  it('A-01 跨 binding / entry 按 agent 去重、只匹配 trigger、空数组回 size 0 Set、每次新实例', () => {
    const entries = [
      entryOf(
        fileOf({
          name: 'h1',
          agent: 'permission-reviewer',
          bindings: [binding('permission.request')]
        })
      ),
      entryOf(
        fileOf({
          name: 'h2',
          agent: 'permission-reviewer',
          bindings: [binding('permission.request')]
        })
      ),
      entryOf(
        fileOf({
          name: 'h3',
          agent: 'second-reviewer',
          bindings: [binding('permission.request'), binding('permission.request')]
        })
      ),
      entryOf(
        fileOf({
          name: 'auto-title',
          agent: 'titler',
          bindings: [binding('session.prompt-accepted')]
        })
      ),
      entryOf(
        fileOf({ name: 'timer-hook', agent: 'timer-bot', bindings: [binding('timer.fired')] })
      ),
      entryOf(fileOf({ name: 'empty', agent: 'nobody', bindings: [] }))
    ]

    const names = agentsBoundToTrigger(entries, 'permission.request')
    expect([...names].sort()).toEqual(['permission-reviewer', 'second-reviewer'])
    expect(names.has('titler')).toBe(false)
    expect(names.has('timer-bot')).toBe(false)
    expect(names).not.toBe(agentsBoundToTrigger(entries, 'permission.request'))
    expect(agentsBoundToTrigger([], 'permission.request')).toBeInstanceOf(Set)
    expect(agentsBoundToTrigger([], 'permission.request').size).toBe(0)
    const timerTrigger = 'timer.fired' as Parameters<typeof agentsBoundToTrigger>[1]
    expect([...agentsBoundToTrigger(entries, timerTrigger)]).toEqual(['timer-bot'])
  })
})

describe('permissionReview · 早退与 reviewer 身份', () => {
  it('A-02 user 主体与审查员 spawned 主体早退回 null、不触碰转写/decide/回调', async () => {
    const deps = makeDeps()
    const onReviewingChange = vi.fn()
    const svc = createPermissionReviewService({ ...deps, onReviewingChange })

    const userEvent = makeEvent(sidOf('user'), { subject: { kind: 'user' } })
    expect(await svc.reviewPermissionRequest(userEvent)).toBeNull()
    expect(deps.reviewerAgentNames).not.toHaveBeenCalled()
    expect(deps.decide).not.toHaveBeenCalled()
    expect(deps.readTranscript).not.toHaveBeenCalled()
    expect(deps.parentSessionIdOf).not.toHaveBeenCalled()
    expect(onReviewingChange).not.toHaveBeenCalled()

    const selfEvent = makeEvent(sidOf('self'), {
      subject: {
        kind: 'agent',
        agentKind: 'spawned',
        profileName: 'permission-reviewer'
      }
    })
    expect(await svc.reviewPermissionRequest(selfEvent)).toBeNull()
    expect(deps.decide).not.toHaveBeenCalled()
    expect(deps.readTranscript).not.toHaveBeenCalled()
    expect(deps.parentSessionIdOf).not.toHaveBeenCalled()
    expect(onReviewingChange).not.toHaveBeenCalled()
  })

  it('A-03 isReviewerAgent / isReviewerIdentity 矩阵与显式集合优先', () => {
    const deps = makeDeps({ reviewerAgentNames: vi.fn(() => new Set(['rev'])) })
    const svc = createPermissionReviewService(deps)

    expect(svc.isReviewerAgent('rev', 'spawned')).toBe(true)
    expect(deps.reviewerAgentNames).toHaveBeenCalledTimes(1)
    expect(svc.isReviewerAgent('rev', 'root')).toBe(false)
    expect(svc.isReviewerAgent('rev', undefined)).toBe(false)
    expect(svc.isReviewerAgent(undefined, 'spawned')).toBe(false)
    expect(svc.isReviewerAgent('other', 'spawned')).toBe(false)
    expect(deps.reviewerAgentNames).toHaveBeenCalledTimes(2)

    deps.reviewerAgentNames.mockClear()
    expect(svc.isReviewerIdentity({ profileName: 'rev', kind: 'spawned' })).toBe(true)
    expect(deps.reviewerAgentNames).toHaveBeenCalledTimes(1)
    deps.reviewerAgentNames.mockClear()
    expect(svc.isReviewerIdentity({ profileName: 'rev', kind: 'root' })).toBe(false)
    // root 短路在查名单之前
    expect(deps.reviewerAgentNames).not.toHaveBeenCalled()
    expect(svc.isReviewerIdentity({ profileName: 'other', kind: 'spawned' })).toBe(false)

    deps.reviewerAgentNames.mockClear()
    const explicit = new Set(['explicit-rev'])
    expect(svc.isReviewerAgent('explicit-rev', 'spawned', explicit)).toBe(true)
    expect(svc.isReviewerAgent('rev', 'spawned', explicit)).toBe(false)
    expect(svc.isReviewerAgent('rev', 'spawned', new Set())).toBe(false)
    expect(deps.reviewerAgentNames).not.toHaveBeenCalled()
  })
})

describe('permissionReview · 判决、异常与 signal / taskId 透传', () => {
  it('A-04 allow/ask/deny verdict 原对象透传；外部可变 Set 立即反映不缓存', async () => {
    const reviewers = new Set(['rev-a'])
    const deps = makeDeps({ reviewerAgentNames: () => reviewers })
    const svc = createPermissionReviewService(deps)

    for (const d of ['allow', 'ask', 'deny'] as const) {
      const v = verdict(d)
      deps.decide.mockResolvedValueOnce({ result: v, hook: `hk-${d}` })
      const ans = await svc.reviewPermissionRequest(makeEvent(sidOf('verdict')))
      expect(ans).toEqual({ verdict: v, source: `hk-${d}` })
      expect(ans?.verdict).toBe(v)
    }

    reviewers.add('late-rev')
    expect(svc.isReviewerAgent('late-rev', 'spawned')).toBe(true)
    reviewers.delete('late-rev')
    expect(svc.isReviewerAgent('late-rev', 'spawned')).toBe(false)
  })

  it('A-05 decide 回 null / reject Error / reject 字符串 / 无 logger', async () => {
    const deps = makeDeps()
    const svc = createPermissionReviewService(deps)

    deps.decide.mockResolvedValueOnce(null)
    expect(await svc.reviewPermissionRequest(makeEvent(sidOf('null')))).toBeNull()
    expect(deps.logger.warn).not.toHaveBeenCalled()

    deps.decide.mockRejectedValueOnce(new Error('model exploded'))
    expect(await svc.reviewPermissionRequest(makeEvent(sidOf('err')))).toBeNull()
    expect(deps.logger.warn).toHaveBeenCalledTimes(1)
    expect(deps.logger.warn.mock.calls[0][0]).toContain('model exploded')

    deps.decide.mockRejectedValueOnce('plain string failure')
    expect(await svc.reviewPermissionRequest(makeEvent(sidOf('str')))).toBeNull()
    expect(deps.logger.warn).toHaveBeenCalledTimes(2)
    expect(deps.logger.warn.mock.calls[1][0]).toContain('plain string failure')

    const bareDeps = makeDeps({ logger: undefined })
    const bare = createPermissionReviewService(bareDeps)
    bareDeps.decide.mockRejectedValueOnce(new Error('no logger'))
    expect(await bare.reviewPermissionRequest(makeEvent(sidOf('bare')))).toBeNull()
  })

  it('A-06 readTranscript reject / parentSessionIdOf 抛错 → null、decide 0 次、warn 1 次、reviewing 配对', async () => {
    for (const mode of ['transcript', 'parent'] as const) {
      const deps = makeDeps()
      const onReviewingChange = vi.fn()
      if (mode === 'transcript') {
        deps.readTranscript.mockRejectedValue(new Error('transcript read failed'))
      } else {
        deps.parentSessionIdOf.mockImplementation(() => {
          throw new Error('parent lookup failed')
        })
      }
      const svc = createPermissionReviewService({ ...deps, onReviewingChange })
      const sid = sidOf(`fail-${mode}`)

      expect(await svc.reviewPermissionRequest(makeEvent(sid))).toBeNull()
      expect(deps.decide).not.toHaveBeenCalled()
      expect(deps.logger.warn).toHaveBeenCalledTimes(1)
      expect(deps.logger.warn.mock.calls[0][0]).toContain(
        mode === 'transcript' ? 'transcript read failed' : 'parent lookup failed'
      )
      expect(onReviewingChange.mock.calls.map(([info]) => info.reviewing)).toEqual([true, false])
    }
  })

  it('A-07 decide 第二参 taskId / 0 / undefined 与可选 signal', async () => {
    const deps = makeDeps()
    const svc = createPermissionReviewService(deps)
    const controller = new AbortController()

    await svc.reviewPermissionRequest(makeEvent(sidOf('t61'), { taskId: 61 }), controller.signal)
    expect(deps.decide.mock.calls[0][1]).toEqual({ signal: controller.signal, ownerTaskId: 61 })

    await svc.reviewPermissionRequest(makeEvent(sidOf('t0'), { taskId: 0 }), controller.signal)
    expect(deps.decide.mock.calls[1][1]).toHaveProperty('ownerTaskId', 0)

    await svc.reviewPermissionRequest(makeEvent(sidOf('tnone')))
    expect(Object.prototype.hasOwnProperty.call(deps.decide.mock.calls[2][1], 'ownerTaskId')).toBe(
      false
    )
  })

  it('A-08 onReviewingChange deferred 时序与 sessionId 用请求方而非顶层', async () => {
    const gate = deferred<Awaited<ReturnType<PermissionReviewDeps['decide']>>>()
    const onReviewingChange = vi.fn()
    const deps = makeDeps({
      decide: vi.fn(() => gate.promise),
      parentSessionIdOf: vi.fn((id: string) => (id === 'SUB' ? 'TOP' : null))
    })
    const svc = createPermissionReviewService({ ...deps, onReviewingChange })

    const running = svc.reviewPermissionRequest(
      makeEvent('SUB', { toolCallId: 'tc-9', taskId: 42 })
    )
    await vi.waitFor(() => expect(deps.decide).toHaveBeenCalledTimes(1))
    expect(onReviewingChange).toHaveBeenCalledTimes(1)
    expect(onReviewingChange).toHaveBeenLastCalledWith({
      sessionId: 'SUB',
      toolCallId: 'tc-9',
      taskId: 42,
      reviewing: true
    })

    gate.resolve({ result: verdict('allow'), hook: 'auto-review' })
    await running
    expect(onReviewingChange.mock.calls.map(([info]) => info.reviewing)).toEqual([true, false])

    onReviewingChange.mockClear()
    const noTask = await svc.reviewPermissionRequest(makeEvent('SUB', { toolCallId: 'tc-10' }))
    expect(noTask).not.toBeNull()
    // 第二次 decide 未再挂起，但回调里 taskId 键必须不存在
    for (const [info] of onReviewingChange.mock.calls) {
      expect(Object.prototype.hasOwnProperty.call(info, 'taskId')).toBe(false)
    }
  })

  it('A-09 reviewerAgentNames 为空或 toolCallId 为空时不发回调但照常审查', async () => {
    for (const mode of ['no-reviewers', 'empty-tc'] as const) {
      const deps = makeDeps(
        mode === 'no-reviewers' ? { reviewerAgentNames: vi.fn(() => new Set<string>()) } : {}
      )
      const onReviewingChange = vi.fn()
      const svc = createPermissionReviewService({ ...deps, onReviewingChange })
      const ans = await svc.reviewPermissionRequest(
        makeEvent(sidOf(mode), mode === 'empty-tc' ? { toolCallId: '' } : {})
      )
      expect(onReviewingChange).not.toHaveBeenCalled()
      expect(deps.decide).toHaveBeenCalledTimes(1)
      expect(ans).toEqual({ verdict: verdict('allow'), source: 'auto-review' })
    }
  })

  it('A-10 回调抛错不影响 allow 判决；同 toolCallId 并发审查按各自 taskId 配对并各拿判决', async () => {
    const throwing = vi.fn(() => {
      throw new Error('ui callback broken')
    })
    const deps1 = makeDeps()
    const svc1 = createPermissionReviewService({ ...deps1, onReviewingChange: throwing })
    const ans = await svc1.reviewPermissionRequest(makeEvent(sidOf('cb-throw')))
    expect(ans?.verdict.decision).toBe('allow')
    expect(deps1.logger.warn).not.toHaveBeenCalled()

    const gate61 = deferred<Awaited<ReturnType<PermissionReviewDeps['decide']>>>()
    const gate62 = deferred<Awaited<ReturnType<PermissionReviewDeps['decide']>>>()
    const onReviewingChange = vi.fn()
    const deps2 = makeDeps({
      decide: vi.fn((_payload, opts) =>
        opts?.ownerTaskId === 61 ? gate61.promise : gate62.promise
      )
    })
    const svc2 = createPermissionReviewService({ ...deps2, onReviewingChange })
    const sid = sidOf('concurrent')

    const p61 = svc2.reviewPermissionRequest(makeEvent(sid, { toolCallId: 'call_0', taskId: 61 }))
    const p62 = svc2.reviewPermissionRequest(makeEvent(sid, { toolCallId: 'call_0', taskId: 62 }))
    await vi.waitFor(() => expect(deps2.decide).toHaveBeenCalledTimes(2))

    const v62 = verdict('ask')
    const v61 = verdict('allow')
    gate62.resolve({ result: v62, hook: 'hook-62' })
    const ans62 = await p62
    gate61.resolve({ result: v61, hook: 'hook-61' })
    const ans61 = await p61

    expect(ans61).toEqual({ verdict: v61, source: 'hook-61' })
    expect(ans62).toEqual({ verdict: v62, source: 'hook-62' })
    const all = onReviewingChange.mock.calls.map(([info]) => info)
    expect(all).toHaveLength(4)
    expect(all.filter((i) => i.taskId === 61).map((i) => i.reviewing)).toEqual([true, false])
    expect(all.filter((i) => i.taskId === 62).map((i) => i.reviewing)).toEqual([true, false])
  })
})

describe('permissionReview · payload 投影', () => {
  it('A-11 payload 骨架、tool/target/policy/facts/agent 与惰性 getter 边界', async () => {
    const deps = makeDeps()
    const svc = createPermissionReviewService(deps)

    const base = await svc.buildPermissionRequestPayload(makeEvent(sidOf('p-base')))
    expect(Object.keys(base).sort()).toEqual([
      'agent',
      'delegatedTasks',
      'operation',
      'policy',
      'recentOperations',
      'sessionId',
      'userMessages'
    ])

    const inv = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-inv'), {
        request: {
          tool: { name: 'session', operation: 'create-sub-session' },
          object: {
            type: 'invocation',
            mcpServer: 'srv',
            mcpTool: 'do-it',
            mcpTrusted: false,
            readOnly: false,
            destructive: false,
            openWorld: false
          }
        }
      })
    )
    expect(inv.operation.tool).toBe('session: create-sub-session')
    expect(inv.operation.facts).toMatchObject({
      mcpServer: 'srv',
      mcpTool: 'do-it',
      mcpTrusted: false,
      readOnly: false,
      destructive: false,
      openWorld: false,
      workingDirectory: '/ws',
      platform: 'linux'
    })
    expect(inv.operation.facts).not.toHaveProperty('command')
    expect(inv.operation.facts).not.toHaveProperty('channel')

    const plainTool = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-tool'), { request: { tool: { name: 'bash' } } })
    )
    expect(plainTool.operation.tool).toBe('bash')
    const noTool = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-notool'), {
        request: { tool: undefined },
        subject: { profileName: undefined, agentKind: undefined }
      })
    )
    expect(noTool.operation.tool).toBe('')
    expect(noTool.agent).toEqual({ profile: '', kind: 'root' })

    const t6001 = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-t6001'), { command: 'a'.repeat(6001) })
    )
    expect(t6001.operation.target).toBe(`${'a'.repeat(6000)}… [1 more chars]`)
    const t6000 = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-t6000'), { command: 'b'.repeat(6000) })
    )
    expect(t6000.operation.target).toBe('b'.repeat(6000))

    const lazySpy = vi.fn(() => {
      throw new Error('lazy getter touched!')
    })
    const cmdObj: Record<string, unknown> = {
      type: 'command',
      command: 'ls',
      channel: 'ssh',
      description: 'sneaky description'
    }
    Object.defineProperty(cmdObj, 'parsedCommands', { get: lazySpy, enumerable: false })
    const cmdPayload = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-lazy'), { request: { object: cmdObj as never } })
    )
    expect(lazySpy).not.toHaveBeenCalled()
    expect(cmdPayload.operation.facts).not.toHaveProperty('description')

    const promptWins = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-pol1'), {
        decision: {
          winning: 'winning-policy#3',
          prompt: { text: 'prompt text', rules: [], policies: ['DisplayPolicy'] }
        }
      })
    )
    expect(promptWins.policy).toEqual({ names: ['DisplayPolicy'], prompt: 'prompt text' })

    const hashFallback = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-pol2'), {
        decision: {
          winning: 'outer#inner-policy#2',
          prompt: { text: '', rules: [], policies: [] }
        }
      })
    )
    expect(hashFallback.policy.names).toEqual(['outer#inner-policy'])
    const noHash = await svc.buildPermissionRequestPayload(
      makeEvent(sidOf('p-pol3'), {
        decision: { winning: 'nohash', prompt: { text: '', rules: [], policies: [] } }
      })
    )
    expect(noHash.policy.names).toEqual([])
  })

  it('A-12 reasoning-blind：只收人话与代发声明、ask 人答/代答分流、截断与首+尾省略', async () => {
    const deps = makeDeps({
      readTranscript: vi.fn(
        async (): Promise<ReviewTranscriptItem[]> => [
          {
            kind: 'ask',
            ts: 60,
            question: 'Q1',
            answer: 'A1',
            answeredBy: { kind: 'session', sessionId: 'S2' }
          },
          { kind: 'user', ts: 20, text: '  普通人的话  ' },
          { kind: 'assistant', ts: 15, text: 'assistant正文不提' },
          {
            kind: 'ask',
            ts: 55,
            question: 'Q2',
            answer: 'A2',
            answeredBy: { kind: 'parent-session', sessionId: 'P' }
          },
          { kind: 'user', ts: 30, text: '人答的', suggested: true },
          {
            kind: 'user',
            ts: 40,
            text: '  trigger 代发  ',
            source: { kind: 'trigger', trigger: 'timer.fired', bot: 'ops-bot' }
          },
          {
            kind: 'user',
            ts: 10,
            text: '  别的会话代发  ',
            source: { kind: 'session', sessionId: 'OTHER' }
          },
          { kind: 'user', ts: 25, text: '系统注入通知', systemWritten: true },
          { kind: 'ask', ts: 50, question: 'Proceed?', answer: 'yes human' }
        ]
      )
    })
    const svc = createPermissionReviewService(deps)
    const p = await svc.buildPermissionRequestPayload(makeEvent(sidOf('p-blind')))

    expect(p.userMessages).toEqual([
      '普通人的话',
      '(the user accepted this suggestion, which the agent wrote) 人答的',
      '(answering the agent\'s question "Proceed?") yes human'
    ])
    expect(p.delegatedTasks).toHaveLength(4)
    expect(p.delegatedTasks).toEqual(
      expect.arrayContaining([
        '别的会话代发',
        '(sent by a scheduled trigger on behalf of bot "ops-bot", not typed by the user now) trigger 代发',
        '(another session answered the agent\'s question "Q1" for the user) A1',
        '(the parent session answered the agent\'s question "Q2" for the user) A2'
      ])
    )
    expect(JSON.stringify(p.userMessages)).not.toContain('assistant正文不提')
    expect(JSON.stringify(p.userMessages)).not.toContain('系统注入通知')

    const longDeps = makeDeps({
      readTranscript: vi.fn(
        async (): Promise<ReviewTranscriptItem[]> => [
          { kind: 'user', ts: 1, text: 'x'.repeat(1600) }
        ]
      )
    })
    const longP = await createPermissionReviewService(longDeps).buildPermissionRequestPayload(
      makeEvent(sidOf('p-long'))
    )
    expect(longP.userMessages).toEqual([`${'x'.repeat(1500)}… [100 more chars]`])

    // 首 1 + 尾 8 = 9 条保留；11 条输入省略中间 2 条、结果长度恰 10（10 条输入则省略 1 条）
    const elevenDeps = makeDeps({
      readTranscript: vi.fn(async () =>
        Array.from({ length: 11 }, (_, i) => ({
          kind: 'user' as const,
          ts: i + 1,
          text: `m${i}`
        }))
      )
    })
    const elevenP = await createPermissionReviewService(elevenDeps).buildPermissionRequestPayload(
      makeEvent(sidOf('p-eleven'))
    )
    expect(elevenP.userMessages).toHaveLength(10)
    expect(elevenP.userMessages[0]).toBe('m0')
    expect(elevenP.userMessages[1]).toBe('(2 earlier messages omitted)')
    expect(elevenP.userMessages.slice(2)).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'])

    const tenDeps = makeDeps({
      readTranscript: vi.fn(async () =>
        Array.from({ length: 10 }, (_, i) => ({
          kind: 'user' as const,
          ts: i + 1,
          text: `m${i}`
        }))
      )
    })
    const tenP = await createPermissionReviewService(tenDeps).buildPermissionRequestPayload(
      makeEvent(sidOf('p-ten'))
    )
    expect(tenP.userMessages).toHaveLength(10)
    expect(tenP.userMessages[1]).toBe('(1 earlier messages omitted)')

    const nineDeps = makeDeps({
      readTranscript: vi.fn(async () =>
        Array.from({ length: 9 }, (_, i) => ({
          kind: 'user' as const,
          ts: i + 1,
          text: `m${i}`
        }))
      )
    })
    const nineP = await createPermissionReviewService(nineDeps).buildPermissionRequestPayload(
      makeEvent(sidOf('p-nine'))
    )
    expect(nineP.userMessages).toHaveLength(9)
    expect(nineP.userMessages.some((t) => t.includes('omitted'))).toBe(false)
  })

  it('A-13 子会话归属 TOP/SUB、children 来源分流、环有界、无来源子会话全进 delegatedTasks', async () => {
    const topItems: ReviewTranscriptItem[] = [{ kind: 'user', ts: 1, text: '顶层人话' }]
    const subItems: ReviewTranscriptItem[] = [
      { kind: 'user', ts: 5, text: 'c0' },
      {
        kind: 'user',
        ts: 10,
        text: 'c1',
        source: { kind: 'parent-session', sessionId: 'TOP' }
      },
      { kind: 'user', ts: 15, text: 'c2' },
      { kind: 'ask', ts: 20, question: 'sub q?', answer: 'sub human answer' },
      {
        kind: 'ask',
        ts: 25,
        question: 'parent q?',
        answer: 'parent answer',
        answeredBy: { kind: 'parent-session', sessionId: 'TOP' }
      }
    ]
    const readTranscript = vi.fn(async (id: string) =>
      id === 'TOP' ? topItems : id === 'SUB' ? subItems : []
    )
    const parentSessionIdOf = vi.fn((id: string) => (id === 'SUB' ? 'TOP' : null))
    const svc = createPermissionReviewService(makeDeps({ readTranscript, parentSessionIdOf }))

    const p = await svc.buildPermissionRequestPayload(makeEvent('SUB'))
    expect(p.sessionId).toBe('SUB')
    expect(readTranscript.mock.calls.map(([id]) => id).sort()).toEqual(['SUB', 'TOP'])
    expect(p.userMessages).toEqual([
      '顶层人话',
      'c2',
      '(answering the agent\'s question "sub q?") sub human answer'
    ])
    expect(p.userMessages).not.toContain('c0')
    expect(p.userMessages).not.toContain('c1')
    expect(p.delegatedTasks).toContain('c0')
    expect(p.delegatedTasks).toContain('c1')
    expect(p.delegatedTasks).toContain(
      '(the parent session answered the agent\'s question "parent q?" for the user) parent answer'
    )

    const cycleParent = vi.fn((id: string) => (id === 'A' ? 'B' : 'A'))
    const cycleSvc = createPermissionReviewService(makeDeps({ parentSessionIdOf: cycleParent }))
    await expect(cycleSvc.buildPermissionRequestPayload(makeEvent('A'))).resolves.toBeDefined()
    expect(cycleParent.mock.calls.length).toBeLessThanOrEqual(4)

    const legacySub = vi.fn(async (id: string) =>
      id === 'TOP'
        ? [{ kind: 'user' as const, ts: 1, text: 'top human' }]
        : [
            { kind: 'user' as const, ts: 2, text: 'legacy task 1' },
            { kind: 'user' as const, ts: 3, text: 'legacy task 2' }
          ]
    )
    const legacyP = await createPermissionReviewService(
      makeDeps({
        readTranscript: legacySub,
        parentSessionIdOf: vi.fn((id: string) => (id === 'SUB' ? 'TOP' : null))
      })
    ).buildPermissionRequestPayload(makeEvent('SUB'))
    expect(legacyP.userMessages).toEqual(['top human'])
    expect(legacyP.delegatedTasks).toEqual(['legacy task 1', 'legacy task 2'])
  })

  it('A-14 recentOperations：真实 recordDecision、先滤后取再反转、target/outcome 文案', async () => {
    const sid = sidOf('recent')
    const otherSid = sidOf('other-session')
    const reviewers = new Set(['permission-reviewer'])

    const rec = (
      over: Partial<SecurityDecisionRecord> & { toolCallId: string }
    ): SecurityDecisionRecord => ({
      ts: Date.now(),
      sessionId: sid,
      toolName: 'bash',
      subject: { kind: 'agent', profileName: 'work', agentKind: 'root' },
      action: 'execute',
      objectKind: 'command',
      objectSummary: 'x',
      effect: 'allow',
      matched: [],
      winning: 'default',
      evaluateMs: 1,
      ...over
    })

    for (let i = 0; i < 14; i++) {
      recordDecision(rec({ toolCallId: `tc-${i}`, objectSummary: `op-${i}` }))
      if (i % 3 === 0) {
        recordDecision(rec({ toolCallId: 'current-tc', objectSummary: 'CURRENT' }))
        recordDecision(
          rec({
            toolCallId: `rev-${i}`,
            objectSummary: `REVIEWER-${i}`,
            subject: {
              kind: 'agent',
              profileName: 'permission-reviewer',
              agentKind: 'spawned'
            }
          })
        )
        recordDecision(
          rec({ sessionId: otherSid, toolCallId: `other-${i}`, objectSummary: `OTHER-${i}` })
        )
      }
    }
    // 末尾再压 3 条特定 outcome 的普通记录，保证落在被保留的 10 条窗口内
    recordDecision(
      rec({
        toolCallId: 'o-user',
        objectSummary: 'op-user',
        effect: 'ask',
        userResponse: 'allowed'
      })
    )
    recordDecision(
      rec({
        toolCallId: 'o-rdeny',
        objectSummary: 'op-rdeny',
        effect: 'ask',
        review: { decision: 'allow', risk: 'low', source: 'auto-review', ms: 3 },
        userResponse: 'denied'
      })
    )
    recordDecision(rec({ toolCallId: 'o-allow', objectSummary: 'op-allow', effect: 'allow' }))

    const deps = makeDeps({ reviewerAgentNames: () => reviewers })
    const svc = createPermissionReviewService(deps)
    const p = await svc.buildPermissionRequestPayload(makeEvent(sid, { toolCallId: 'current-tc' }))

    expect(p.recentOperations).toHaveLength(10)
    const targets = p.recentOperations.map((r) => r.target)
    expect(targets[0]).toBe('bash: op-7')
    expect(targets.slice(-3)).toEqual(['bash: op-user', 'bash: op-rdeny', 'bash: op-allow'])
    expect(targets).toEqual([
      'bash: op-7',
      'bash: op-8',
      'bash: op-9',
      'bash: op-10',
      'bash: op-11',
      'bash: op-12',
      'bash: op-13',
      'bash: op-user',
      'bash: op-rdeny',
      'bash: op-allow'
    ])
    const outcomes = new Map(p.recentOperations.map((r) => [r.target, r.outcome]))
    expect(outcomes.get('bash: op-user')).toBe('user allowed')
    expect(outcomes.get('bash: op-rdeny')).toBe('reviewer allow, then user denied')
    expect(outcomes.get('bash: op-allow')).toBe('allowed')
    expect(JSON.stringify(p.recentOperations)).not.toContain('CURRENT')
    expect(JSON.stringify(p.recentOperations)).not.toContain('REVIEWER')
    expect(JSON.stringify(p.recentOperations)).not.toContain('OTHER')
  })
})
