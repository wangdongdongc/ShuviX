/**
 * 共享 `SessionTool`（`session` 工具单一实现）的工具层契约测试：
 *
 *   - 纯内存 stub `SessionToolHost` / `SessionToolRunner`，不碰数据库、文件系统或模型；
 *   - 经 `invokeTool` 驱动真实 `BaseTool` 模板与 durable `execute`，读取的 `result.content` 是
 *     durable `output` 补齐后的文本块数组（`resultText` 拼纯文本）。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  SESSION_DESCRIPTION,
  SESSION_TOOL_NAME,
  SessionParamsSchema as IndexSessionParamsSchema
} from '@shuvix/agent-runtime'
import { SessionParamsSchema, SessionTool } from '../sessionTool'
import type { SessionToolHost } from '../sessionTool'
import type { SessionToolRunner, SubSessionInfo } from '../sessionToolTypes'
import { invokeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const EXPECTED_ACTIONS = [
  'set-title',
  'create-sub-session',
  'prompt-session',
  'wait-for-sessions',
  'wait-for-next-turn',
  'list-sessions',
  'read-session',
  'stop-session',
  'answer-session',
  'steer-session',
  'inspect-session',
  'move-session'
]

const LEGACY_ACTION_NAMES = [
  'prompt-sub-session',
  'wait-for-sub-sessions',
  'list-sub-sessions',
  'read-sub-session',
  'stop-sub-session',
  'answer-sub-session',
  'steer-sub-session',
  'inspect-sub-session'
]

function info(
  id: string,
  overrides: Partial<SubSessionInfo> & { answer?: string; isError?: boolean } = {}
): SubSessionInfo & { answer?: string; isError?: boolean } {
  return {
    id,
    title: `Title-${id}`,
    status: 'idle',
    relation: 'sub-session',
    driven: false,
    updatedAt: 1,
    ...overrides
  }
}

function makeRunner(overrides: Partial<SessionToolRunner> = {}): SessionToolRunner {
  return {
    create: vi.fn(async () => ({ id: 'child-1', title: 'child-1' })),
    prompt: vi.fn(async () => ({ kind: 'started' as const, id: 'child-1' })),
    answer: vi.fn(async () => ({ kind: 'started' as const, id: 't1' })),
    steer: vi.fn(async () => ({ id: 't1', title: 'Title-t1' })),
    inspect: vi.fn(async () => {
      throw new Error('inspect not stubbed')
    }),
    wait: vi.fn(async () => ({ kind: 'settled' as const, results: [] })),
    waitForFollowingTurn: vi.fn(async () => ({ kind: 'settled' as const, results: [] })),
    list: vi.fn(() => ({ subSessions: [] })),
    listActive: vi.fn(() => ({
      since: '2026-12-24',
      until: '2026-12-24',
      rows: [],
      hidden: 0,
      truncated: 0
    })),
    read: vi.fn(async () => ({ info: info('t1'), answer: 'ok' })),
    stop: vi.fn(async () => ({ stopped: true, id: 't1' })),
    ...overrides
  }
}

function makeHost(overrides: Partial<SessionToolHost> = {}): SessionToolHost {
  return {
    label: 'Session label',
    sessionId: () => 'root-owner',
    runner: makeRunner(),
    setTitleRefusal: () => null,
    updateTitle: vi.fn(async () => undefined),
    authorizeAccess: vi.fn(async () => undefined),
    canReadSession: () => true,
    ...overrides
  }
}

function actionEnum(schema: unknown): string[] {
  const s = schema as { properties?: { action?: { enum?: string[] } } }
  const values = s.properties?.action?.enum
  if (!values) throw new Error('action enum missing on schema')
  return values
}

describe('SessionTool · 共享 schema / 实例与宿主能力契约', () => {
  it('ST-01：实例契约 guard（name/replay/label/description/schema 引用与恰 12 个 action）', () => {
    const host = makeHost()
    const tool = new SessionTool(host)

    expect(tool.name).toBe('session')
    expect(tool.name).toBe(SESSION_TOOL_NAME)
    expect(tool.replay).toBe('safe')
    expect(tool.label).toBe(host.label)
    expect(tool.description).toBe(SESSION_DESCRIPTION)
    expect(tool.parameters).toBe(SessionParamsSchema)
    // 包入口再导出与模块导出是同一个引用（单一真源；桌面 session.ts 顶层有 registerBuiltinTool 与服务副作用，不在纯单测里 import）
    expect(IndexSessionParamsSchema).toBe(SessionParamsSchema)

    const actions = actionEnum(SessionParamsSchema)
    expect(actions).toHaveLength(12)
    expect([...actions].sort()).toEqual([...EXPECTED_ACTIONS].sort())
    for (const legacy of LEGACY_ACTION_NAMES) {
      expect(actions).not.toContain(legacy)
    }
  })

  it('ST-02：host 省略 move 端口时 move-session 返回明确错误且 runner 零调用', async () => {
    const runner = makeRunner()
    const host = makeHost({ runner })
    const tool = new SessionTool(host)

    const { result } = await invokeTool(tool, {
      action: 'move-session',
      session_ids: ['a', 'b']
    } as never)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe('Moving sessions is not supported on this host.')
    for (const fn of Object.values(runner)) {
      expect(vi.mocked(fn as (...args: unknown[]) => unknown).mock.calls.length).toBe(0)
    }
  })

  it('ST-03：carryRedactionsTo 仅在带非空 session_id 的 answer-session 调用且先于 runner.answer', async () => {
    const order: string[] = []
    const carryTo = vi.fn<NonNullable<SessionToolHost['carryRedactionsTo']>>(async () => {
      order.push('carryTo')
    })
    const answer = vi.fn<SessionToolRunner['answer']>(async () => {
      order.push('answer')
      return { kind: 'started' as const, id: 't1' }
    })

    // ① session_id 带空白 + message + selections
    {
      const host = makeHost({
        runner: makeRunner({ answer }),
        carryRedactionsTo: carryTo
      })
      const tool = new SessionTool(host)
      const { result } = await invokeTool(tool, {
        action: 'answer-session',
        session_id: ' t1 ',
        message: 'm',
        selections: ['A']
      } as never)
      expect(result.isError).not.toBe(true)
      expect(carryTo).toHaveBeenCalledTimes(1)
      expect(carryTo).toHaveBeenCalledWith('root-owner', 't1', ['m', 'A'])
      expect(answer).toHaveBeenCalledTimes(1)
      expect(answer.mock.calls[0]![0].childId).toBe('t1')
      expect(order).toEqual(['carryTo', 'answer'])
    }

    // ② prompt-session 不调 carryRedactionsTo
    {
      order.length = 0
      carryTo.mockClear()
      const host = makeHost({
        runner: makeRunner({
          prompt: vi.fn(async () => ({ kind: 'started' as const, id: 't1' }))
        }),
        carryRedactionsTo: carryTo
      })
      const tool = new SessionTool(host)
      await invokeTool(tool, {
        action: 'prompt-session',
        session_id: ' t1 ',
        message: 'm'
      } as never)
      expect(carryTo).not.toHaveBeenCalled()
    }

    // ③ answer-session 无 session_id（含纯空白）不调 carryRedactionsTo
    for (const raw of [undefined, '   ']) {
      carryTo.mockClear()
      answer.mockClear()
      const host = makeHost({ runner: makeRunner({ answer }), carryRedactionsTo: carryTo })
      const tool = new SessionTool(host)
      await invokeTool(tool, {
        action: 'answer-session',
        ...(raw !== undefined ? { session_id: raw } : {}),
        message: 'm'
      } as never)
      expect(carryTo).not.toHaveBeenCalled()
      expect(answer).toHaveBeenCalledTimes(1)
    }

    // ④ 不传 carryRedactionsTo 时 runner.answer 仍正常执行
    {
      answer.mockClear()
      const host = makeHost({ runner: makeRunner({ answer }) })
      const tool = new SessionTool(host)
      const { result } = await invokeTool(tool, {
        action: 'answer-session',
        session_id: 't1',
        message: 'm'
      } as never)
      expect(result.isError).not.toBe(true)
      expect(answer).toHaveBeenCalledTimes(1)
    }
  })

  it('ST-04：carryRedactionsFrom 仅在结果含占位符且属 CARRY_BACK_ACTIONS 时按目标/sources 推导调用', async () => {
    const placeholderAnswer = 'token KEY_abcdefgh'

    // ① read-session 带 session_id:'t1' → sources ['t1']
    {
      const carryFrom = vi.fn<NonNullable<SessionToolHost['carryRedactionsFrom']>>(
        async () => undefined
      )
      const host = makeHost({
        runner: makeRunner({
          read: vi.fn(async () => ({ info: info('t1'), answer: placeholderAnswer }))
        }),
        carryRedactionsFrom: carryFrom
      })
      const tool = new SessionTool(host)
      await invokeTool(tool, { action: 'read-session', session_id: ' t1 ' } as never)
      expect(carryFrom).toHaveBeenCalledTimes(1)
      const [sources, targetOwner, texts] = carryFrom.mock.calls[0]!
      expect(sources).toEqual(['t1'])
      expect(targetOwner).toBe('root-owner')
      expect(texts.some((t) => t.includes('KEY_abcdefgh'))).toBe(true)
    }

    // ②a wait-for-sessions 无 session_id 且 runner.list 返回 c1/c2 → sources ['c1','c2']
    {
      const carryFrom = vi.fn<NonNullable<SessionToolHost['carryRedactionsFrom']>>(
        async () => undefined
      )
      const list = vi.fn(() => ({ subSessions: [info('c1'), info('c2')] }))
      const host = makeHost({
        runner: makeRunner({
          list,
          wait: vi.fn(async () => ({
            kind: 'settled' as const,
            results: [info('c1', { answer: placeholderAnswer })]
          }))
        }),
        carryRedactionsFrom: carryFrom
      })
      const tool = new SessionTool(host)
      await invokeTool(tool, { action: 'wait-for-sessions' } as never)
      expect(carryFrom).toHaveBeenCalledTimes(1)
      expect(carryFrom.mock.calls[0]![0]).toEqual(['c1', 'c2'])
    }

    // ②b runner.list 返回 {error:'x'} → sources []
    {
      const carryFrom = vi.fn<NonNullable<SessionToolHost['carryRedactionsFrom']>>(
        async () => undefined
      )
      const host = makeHost({
        runner: makeRunner({
          list: vi.fn(() => ({ error: 'x' })),
          wait: vi.fn(async () => ({
            kind: 'settled' as const,
            results: [info('c1', { answer: placeholderAnswer })]
          }))
        }),
        carryRedactionsFrom: carryFrom
      })
      const tool = new SessionTool(host)
      await invokeTool(tool, { action: 'wait-for-sessions' } as never)
      expect(carryFrom).toHaveBeenCalledTimes(1)
      expect(carryFrom.mock.calls[0]![0]).toEqual([])
    }

    // ③ 普通文本 'all good'（无占位符）→ 不调
    {
      const carryFrom = vi.fn<NonNullable<SessionToolHost['carryRedactionsFrom']>>(
        async () => undefined
      )
      const host = makeHost({
        runner: makeRunner({
          read: vi.fn(async () => ({ info: info('t1'), answer: 'all good' }))
        }),
        carryRedactionsFrom: carryFrom
      })
      const tool = new SessionTool(host)
      await invokeTool(tool, { action: 'read-session', session_id: 't1' } as never)
      expect(carryFrom).not.toHaveBeenCalled()
    }

    // ④ 非 CARRY_BACK_ACTIONS（set-title 回执含 KEY_abcdefgh）→ 不调
    {
      const carryFrom = vi.fn<NonNullable<SessionToolHost['carryRedactionsFrom']>>(
        async () => undefined
      )
      const host = makeHost({ carryRedactionsFrom: carryFrom })
      const tool = new SessionTool(host)
      const { result } = await invokeTool(tool, {
        action: 'set-title',
        title: 'KEY_abcdefgh'
      } as never)
      expect(resultText(result)).toContain('KEY_abcdefgh')
      expect(carryFrom).not.toHaveBeenCalled()
    }
  })
})
