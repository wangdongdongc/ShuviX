import { describe, expect, it, vi } from 'vitest'
import { GOAL_OBJECTIVE_MAX_CHARS } from '@shuvix/chat-protocol/types/goal'
import type { SessionForkResult } from '@shuvix/chat-protocol/sessionFork'
import {
  GoalCore,
  type GoalAgentHandle,
  type GoalCorePorts,
  type GoalSessionRow
} from '../goalCore'

function makeSession(overrides: Partial<GoalSessionRow> = {}): GoalSessionRow {
  return {
    id: 'worker-1',
    title: 'My Feature Work',
    parentId: null,
    settings: {},
    ...overrides
  }
}

function makeAgentHandle(overrides: Partial<GoalAgentHandle> = {}): GoalAgentHandle {
  return {
    maskTexts: vi.fn(async (texts: string[]) => [...texts]),
    maskComposerTexts: vi.fn(async (texts: string[]) => [...texts]),
    admitSteer: vi.fn(async () => ({})),
    ...overrides
  }
}

function makeTranslator(): GoalCorePorts['t'] {
  return (key, vars) => {
    if (key === 'agent.defaultTitle') return 'New Chat'
    if (key === 'goal.managerTitle') return `Goal · ${String(vars?.title ?? '')}`
    if (!vars) return key
    return `${key}:${JSON.stringify(vars)}`
  }
}

function makePorts(
  sessions: GoalSessionRow[],
  overrides: Partial<GoalCorePorts> = {}
): {
  ports: GoalCorePorts
  agent: GoalAgentHandle
  mocks: {
    forkSession: ReturnType<typeof vi.fn>
    markGoalManager: ReturnType<typeof vi.fn>
    grantSessionWrite: ReturnType<typeof vi.fn>
    ensureAgentHandle: ReturnType<typeof vi.fn>
    updateManagerTitle: ReturnType<typeof vi.fn>
    signalsReady: ReturnType<typeof vi.fn>
    deleteSession: ReturnType<typeof vi.fn>
    broadcastSessionListChanged: ReturnType<typeof vi.fn>
  }
} {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const agent = makeAgentHandle()
  const mocks = {
    forkSession: vi.fn(
      async (): Promise<SessionForkResult> => ({ success: true, sessionId: 'mgr-1' })
    ),
    markGoalManager: vi.fn(async () => undefined),
    grantSessionWrite: vi.fn(async () => undefined),
    ensureAgentHandle: vi.fn(async () => agent as GoalAgentHandle | undefined),
    updateManagerTitle: vi.fn(async () => undefined),
    signalsReady: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    broadcastSessionListChanged: vi.fn()
  }

  const ports: GoalCorePorts = {
    findSession: (id) => byId.get(id),
    listSessions: () => [...byId.values()],
    isEphemeral: () => false,
    getGoalManagerOf: (id) => byId.get(id)?.settings?.goalManagerOf,
    getSessionRunStatus: () => 'idle',
    runningSubSessionCount: () => 0,
    getDrivenRunParentId: () => undefined,
    forkSession: mocks.forkSession,
    markGoalManager: mocks.markGoalManager,
    grantSessionWrite: mocks.grantSessionWrite,
    ensureAgentHandle: mocks.ensureAgentHandle,
    updateManagerTitle: mocks.updateManagerTitle,
    signalsReady: mocks.signalsReady,
    deleteSession: mocks.deleteSession,
    broadcastSessionListChanged: mocks.broadcastSessionListChanged,
    t: makeTranslator(),
    createGoalId: () => 'g_fixed01',
    ...overrides
  }

  return { ports, agent, mocks }
}

describe('GoalCore', () => {
  it('GOAL-01 目标长度校验：拒绝空串/纯空白/非字符串/超 4000 字符，放行 trim 后恰好 4000 字符', async () => {
    const worker = makeSession()
    const { ports, mocks } = makePorts([worker])
    const core = new GoalCore(ports)

    for (const bad of [
      '',
      '   \n\t  ',
      null,
      undefined,
      123,
      'x'.repeat(GOAL_OBJECTIVE_MAX_CHARS + 1)
    ]) {
      const res = await core.start(worker.id, bad)
      expect(res, String(bad).slice(0, 20)).toEqual({
        ok: false,
        error: `goal.errorObjectiveLength:${JSON.stringify({ max: GOAL_OBJECTIVE_MAX_CHARS })}`
      })
    }
    expect(mocks.forkSession).not.toHaveBeenCalled()

    // trim 后恰好 4000 字符放行
    const exact = `  ${'a'.repeat(GOAL_OBJECTIVE_MAX_CHARS)}  `
    await expect(core.start(worker.id, exact)).resolves.toEqual({ ok: true, sessionId: 'mgr-1' })
  })

  it('GOAL-02 eligible & start 资格校验：拒绝不存在/子会话/bot/笔记本/Chrome tab/临时会话，管理员会话返回专属错误', async () => {
    const cases: Array<{
      label: string
      row?: GoalSessionRow
      extra?: Partial<GoalCorePorts>
      expectedError: string
    }> = [
      { label: 'missing', row: undefined, expectedError: 'goal.errorNotEligible' },
      {
        label: 'sub-session',
        row: makeSession({ id: 'sub', parentId: 'root' }),
        expectedError: 'goal.errorNotEligible'
      },
      {
        label: 'bot',
        row: makeSession({ id: 'bot', settings: { bot: 'daily' } }),
        expectedError: 'goal.errorNotEligible'
      },
      {
        label: 'notebook',
        row: makeSession({ id: 'nb', settings: { notebookPath: 'a.md' } }),
        expectedError: 'goal.errorNotEligible'
      },
      {
        label: 'chrome tab',
        row: makeSession({
          id: 'tab',
          settings: { chromeTab: { installId: 'inst-1', runId: 'run-1', tabId: 1 } }
        }),
        expectedError: 'goal.errorNotEligible'
      },
      {
        label: 'ephemeral',
        row: makeSession({ id: 'eph' }),
        extra: { isEphemeral: (id) => id === 'eph' },
        expectedError: 'goal.errorNotEligible'
      },
      {
        label: 'goal manager itself',
        row: makeSession({ id: 'mgr', settings: { goalManagerOf: 'worker-1' } }),
        expectedError: 'goal.errorManagerSession'
      }
    ]

    for (const c of cases) {
      const { ports, mocks } = makePorts(c.row ? [c.row] : [], c.extra)
      const core = new GoalCore(ports)
      expect(core.eligible(c.row), c.label).toBe(false)
      await expect(core.start(c.row?.id ?? 'missing', 'Ship feature'), c.label).resolves.toEqual({
        ok: false,
        error: c.expectedError
      })
      expect(mocks.forkSession, c.label).not.toHaveBeenCalled()
    }

    const normal = makeSession()
    const { ports } = makePorts([normal])
    expect(new GoalCore(ports).eligible(normal)).toBe(true)
  })

  it('GOAL-03 忙碌管理员冲突（running / waiting-input / runningSubSessionCount > 0）拒绝，idle 历史管理员放行', async () => {
    const worker = makeSession({ id: 'w1' })
    const oldMgr = makeSession({
      id: 'm1',
      title: 'Goal · Old Run',
      settings: { goalManagerOf: 'w1' }
    })

    for (const [label, extra] of [
      ['running', { getSessionRunStatus: (id: string) => (id === 'm1' ? 'running' : 'idle') }],
      [
        'waiting-input',
        { getSessionRunStatus: (id: string) => (id === 'm1' ? 'waiting-input' : 'idle') }
      ],
      ['running sub-session', { runningSubSessionCount: (id: string) => (id === 'm1' ? 1 : 0) }]
    ] as const) {
      const { ports, mocks } = makePorts([worker, oldMgr], extra)
      const core = new GoalCore(ports)
      await expect(core.start('w1', 'New objective'), label).resolves.toEqual({
        ok: false,
        error: `goal.errorManagerBusy:${JSON.stringify({ title: 'Goal · Old Run' })}`
      })
      expect(mocks.forkSession, label).not.toHaveBeenCalled()
    }

    // 仅有 idle 且无运行中子会话的历史管理员 -> 放行
    const { ports } = makePorts([worker, oldMgr])
    await expect(new GoalCore(ports).start('w1', 'New objective')).resolves.toEqual({
      ok: true,
      sessionId: 'mgr-1'
    })
  })

  it('GOAL-04 fork 拒绝原因映射：busy / not_forkable / no_session / failed / invalid_target', async () => {
    const worker = makeSession()
    const cases: Array<[SessionForkResult & { success: false }, string]> = [
      [{ success: false, reason: 'busy' }, 'goal.errorBusy'],
      [{ success: false, reason: 'not_forkable' }, 'goal.errorNotEligible'],
      [{ success: false, reason: 'no_session' }, 'goal.errorNotEligible'],
      [{ success: false, reason: 'failed' }, 'goal.errorForkFailed'],
      [{ success: false, reason: 'invalid_target' }, 'goal.errorForkFailed']
    ]

    for (const [forkRes, expected] of cases) {
      const { ports } = makePorts([worker], {
        forkSession: vi.fn(async () => forkRes)
      })
      await expect(new GoalCore(ports).start(worker.id, 'Do it'), forkRes.reason).resolves.toEqual({
        ok: false,
        error: expected
      })
    }
  })

  it('GOAL-05 成功编排顺序、maskTexts/maskComposerTexts 脱敏、标题派生与截断、admitSteer 与广播', async () => {
    const order: string[] = []
    const worker = makeSession({ id: 'w1', title: 'Checkout Refactor' })

    const agent = makeAgentHandle({
      maskTexts: vi.fn(async (texts) => {
        order.push('maskTexts')
        return texts.map((t) => t.replace('SECRET', '[REDACTED]'))
      }),
      admitSteer: vi.fn(async () => {
        order.push('admitSteer')
        return {}
      })
    })

    const markGoalManager = vi.fn(async () => {
      order.push('markGoalManager')
    })
    const grantSessionWrite = vi.fn(async () => {
      order.push('grantSessionWrite')
    })
    const updateManagerTitle = vi.fn(async () => {
      order.push('updateManagerTitle')
    })

    const { ports } = makePorts([worker], {
      forkSession: vi.fn(async () => {
        order.push('forkSession')
        return { success: true as const, sessionId: 'mgr-1' }
      }),
      markGoalManager,
      grantSessionWrite,
      ensureAgentHandle: vi.fn(async () => {
        order.push('ensureAgentHandle')
        return agent
      }),
      updateManagerTitle,
      signalsReady: vi.fn(async () => {
        order.push('signalsReady')
      }),
      broadcastSessionListChanged: vi.fn(() => {
        order.push('broadcast')
      })
    })

    const origin = { kind: 'local' } as const
    const res = await new GoalCore(ports).start('w1', 'Ship SECRET safely', origin)
    expect(res).toEqual({ ok: true, sessionId: 'mgr-1' })
    expect(order).toEqual([
      'forkSession',
      'markGoalManager',
      'grantSessionWrite',
      'ensureAgentHandle',
      'maskTexts',
      'updateManagerTitle',
      'signalsReady',
      'admitSteer',
      'broadcast'
    ])
    expect(markGoalManager).toHaveBeenCalledWith('mgr-1', 'w1')
    expect(grantSessionWrite).toHaveBeenCalledWith('mgr-1', 'w1')
    expect(updateManagerTitle).toHaveBeenCalledWith('mgr-1', 'Goal · Checkout Refactor')

    const steerCall = (agent.admitSteer as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(steerCall[0]).toContain('Ship [REDACTED] safely')
    expect(steerCall[0]).toContain('<goal-set id="g_fixed01">')
    expect(steerCall[1]).toMatchObject({
      source: origin,
      display: {
        content: expect.stringContaining('Ship [REDACTED] safely'),
        tokens: { goal: expect.objectContaining({ type: 'goal', id: 'g_fixed01' }) }
      }
    })

    // 传入合法 secrets 时走 maskComposerTexts；默认/空标题取脱敏后首非空行并超 40 字截断加 …
    const defaultWorker = makeSession({ id: 'w2', title: 'New Chat' })
    const longFirstLine = 'B'.repeat(50)
    const composerAgent = makeAgentHandle({
      maskComposerTexts: vi.fn(async (texts) => texts.map((t) => t.replace('tok-123', '[SECRET]'))),
      maskTexts: vi.fn(async (texts) => texts)
    })
    const { ports: p2, mocks: m2 } = makePorts([defaultWorker], {
      ensureAgentHandle: vi.fn(async () => composerAgent)
    })
    const secrets = [{ value: 'tok-123', label: 'token' }]
    await expect(
      new GoalCore(p2).start('w2', `\n  ${longFirstLine} tok-123\nSecond line`, undefined, secrets)
    ).resolves.toEqual({ ok: true, sessionId: 'mgr-1' })
    expect(composerAgent.maskComposerTexts).toHaveBeenCalledTimes(1)
    expect(composerAgent.maskTexts).not.toHaveBeenCalled()
    expect(m2.updateManagerTitle).toHaveBeenCalledWith('mgr-1', `Goal · ${'B'.repeat(40)}…`)
  })

  it('GOAL-06 fork 后任意步骤失败均回滚删除管理员会话并广播，deleteSession 抛错不外泄', async () => {
    const worker = makeSession()

    const failCases: Array<{ label: string; extra: Partial<GoalCorePorts>; expectedErr: string }> =
      [
        {
          label: 'markGoalManager throws',
          extra: {
            markGoalManager: vi.fn(async () => {
              throw new Error('mark failed')
            })
          },
          expectedErr: 'mark failed'
        },
        {
          label: 'grantSessionWrite throws',
          extra: {
            grantSessionWrite: vi.fn(async () => {
              throw new Error('acl failed')
            })
          },
          expectedErr: 'acl failed'
        },
        {
          label: 'ensureAgentHandle returns undefined',
          extra: {
            ensureAgentHandle: vi.fn(async () => undefined)
          },
          expectedErr: 'goal.errorForkFailed'
        },
        {
          label: 'admitSteer returns error',
          extra: {
            ensureAgentHandle: vi.fn(async () =>
              makeAgentHandle({ admitSteer: vi.fn(async () => ({ error: 'steer rejected' })) })
            )
          },
          expectedErr: 'steer rejected'
        },
        {
          label: 'admitSteer throws & deleteSession also throws',
          extra: {
            ensureAgentHandle: vi.fn(async () =>
              makeAgentHandle({
                admitSteer: vi.fn(async () => {
                  throw new Error('steer boom')
                })
              })
            ),
            deleteSession: vi.fn(async () => {
              throw new Error('cleanup boom')
            })
          },
          expectedErr: 'steer boom'
        }
      ]

    for (const c of failCases) {
      const { ports, mocks } = makePorts([worker], c.extra)
      const deleteSpy = c.extra.deleteSession ?? mocks.deleteSession
      await expect(new GoalCore(ports).start(worker.id, 'Do task'), c.label).resolves.toEqual({
        ok: false,
        error: c.expectedErr
      })
      expect(deleteSpy, c.label).toHaveBeenCalledWith('mgr-1')
      expect(mocks.broadcastSessionListChanged, c.label).toHaveBeenCalledTimes(1)
    }
  })

  it('GOAL-07 isGoalManager & quietRunEnd 管理员子会话与被管理员驱动的 worker 静默判定', () => {
    const worker = makeSession({ id: 'w1' })
    const manager = makeSession({ id: 'm1', settings: { goalManagerOf: 'w1' } })
    const normalParent = makeSession({ id: 'p1' })
    const normalChild = makeSession({ id: 'c1', parentId: 'p1' })

    let managerSubCount = 1
    const drivenMap: Record<string, string | undefined> = {
      w1: 'm1',
      c1: 'p1'
    }

    const { ports } = makePorts([worker, manager, normalParent, normalChild], {
      runningSubSessionCount: (id) => (id === 'm1' ? managerSubCount : 0),
      getDrivenRunParentId: (id) => drivenMap[id]
    })
    const core = new GoalCore(ports)

    expect(core.isGoalManager('m1')).toBe(true)
    expect(core.isGoalManager('w1')).toBe(false)
    expect(core.isGoalManager('p1')).toBe(false)

    // 管理员存在运行中子会话 -> true；无子会话 -> false
    expect(core.quietRunEnd('m1')).toBe(true)
    managerSubCount = 0
    expect(core.quietRunEnd('m1')).toBe(false)

    // 被其管理员驱动的 worker -> true
    expect(core.quietRunEnd('w1')).toBe(true)

    // 普通会话或被普通父会话驱动的子会话 -> false
    expect(core.quietRunEnd('p1')).toBe(false)
    expect(core.quietRunEnd('c1')).toBe(false)
  })
})
