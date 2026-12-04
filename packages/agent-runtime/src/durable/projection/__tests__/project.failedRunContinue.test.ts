/**
 * 报错/中断后「继续」的投影层测试（PRJ-01 ~ PRJ-09）：
 *  - isResumableFailureReason 白名单与非法值过滤
 *  - projectSessionView 暴露/屏蔽 run.failure
 *  - dismissedErrors 隐藏错误条目、重试折叠清理与 ProjectionMemo 缓存失效/复用
 *  - SessionProjector 旁路实时刷新 DisplayDoc.dismissedErrors 与重开/viewSnapshot 一致
 */
import type { LiveState } from '@earendil-works/pi-durable'
import type { SessionView } from '@shuvix/chat-protocol/types/sessionView'
import { describe, expect, it } from 'vitest'
import { backgroundContext as BG } from '../../context'
import { DisplayDoc } from '../../docs'
import { modelError } from '../../__tests__/support/faux'
import { makeHost, primeRoot, registerHostCleanup } from '../../__tests__/support/host'
import { waitFor } from '../../__tests__/support/wait'
import { isResumableFailureReason, ProjectionMemo, projectSessionView } from '../project'
import { freshMount } from './projectorSupport'
import { A, E, expectJsonView, META, P, text, U } from './support'

registerHostCleanup()

function projectWithDismissed(
  entries: Parameters<typeof projectSessionView>[1],
  options: {
    live?: unknown
    runState?: 'idle' | 'busy' | 'interrupted'
    memo?: ProjectionMemo
    dismissedErrors?: ReadonlySet<string>
  } = {}
): SessionView {
  return expectJsonView(
    projectSessionView(
      META,
      entries,
      options.live as LiveState | undefined,
      { items: [] },
      new Map(),
      [],
      options.runState ?? 'idle',
      undefined,
      options.memo,
      undefined,
      options.dismissedErrors
    )
  )
}

describe('failed-run continue projection (PRJ-01 ~ PRJ-09)', () => {
  it('PRJ-01: isResumableFailureReason returns true for all 7 resumable reasons', () => {
    const reasons = [
      'model_error',
      'no_model',
      'aborted',
      'turn_limit',
      'interrupted',
      'restart_limit',
      'faulted'
    ] as const
    for (const reason of reasons) {
      expect(isResumableFailureReason(reason), reason).toBe(true)
    }
  })

  it('PRJ-02: isResumableFailureReason returns false for non-resumable and invalid values', () => {
    const invalid: unknown[] = [
      'nothing_to_answer',
      'reset',
      'orphaned',
      'unknown_reason',
      '',
      null,
      undefined,
      42,
      {},
      true
    ]
    for (const value of invalid) {
      expect(isResumableFailureReason(value), String(value)).toBe(false)
    }
  })

  it('PRJ-03: projectSessionView exposes run.failure when idle with resumable runFailure', () => {
    const withDetail = P([U(1, 'hi'), E(2, 'rate limit')], {
      runState: 'idle',
      live: { runFailure: { reason: 'model_error', detail: '429 Too Many Requests' } }
    })
    expect(withDetail.run).toEqual({
      state: 'idle',
      failure: { reason: 'model_error', detail: '429 Too Many Requests' }
    })

    const missingDetail = P([U(1, 'hi')], {
      runState: 'idle',
      live: { runFailure: { reason: 'no_model' } }
    })
    expect(missingDetail.run).toEqual({
      state: 'idle',
      failure: { reason: 'no_model' }
    })
    expect('detail' in missingDetail.run.failure!).toBe(false)

    const emptyDetail = P([U(1, 'hi')], {
      runState: 'idle',
      live: { runFailure: { reason: 'aborted', detail: '' } }
    })
    expect(emptyDetail.run).toEqual({
      state: 'idle',
      failure: { reason: 'aborted' }
    })
    expect('detail' in emptyDetail.run.failure!).toBe(false)
  })

  it('PRJ-04: projectSessionView omits run.failure when idle with non-resumable reason', () => {
    for (const reason of ['nothing_to_answer', 'reset', 'orphaned']) {
      const view = P([U(1, 'hi')], {
        runState: 'idle',
        live: { runFailure: { reason, detail: 'info' } }
      })
      expect(view.run, reason).toEqual({ state: 'idle' })
      expect(view.run.failure, reason).toBeUndefined()
    }
  })

  it('PRJ-05: projectSessionView omits run.failure when busy or interrupted (busy keeps retry/compacting)', () => {
    const busyView = P([U(1, 'hi')], {
      runState: 'busy',
      live: {
        run: { taskId: 1 },
        runFailure: { reason: 'model_error', detail: 'stale failure' },
        generation: { attempt: 2, retry: { at: 123456, error: 'retrying' } },
        compactions: [{ trigger: 'auto', blocking: true, attempt: 1 }]
      }
    })
    expect(busyView.run.state).toBe('busy')
    expect(busyView.run.failure).toBeUndefined()
    expect(busyView.run.retry).toEqual({ attempt: 2, at: 123456, error: 'retrying' })
    expect(busyView.run.compacting).toEqual({ reason: 'auto', blocking: true, attempt: 1 })

    const interruptedView = P([U(1, 'hi')], {
      runState: 'interrupted',
      live: {
        run: { taskId: 1 },
        runFailure: { reason: 'model_error', detail: 'stale failure' }
      }
    })
    expect(interruptedView.run).toEqual({ state: 'interrupted' })
    expect(interruptedView.run.failure).toBeUndefined()
  })

  it('PRJ-06: dismissedErrors hides targeted error_event while preserving others', () => {
    const entries = [
      U(1, 'first'),
      E(2, 'old error'),
      U(3, 'second'),
      A(4, [text('reply')]),
      E(5, 'latest error')
    ]
    const view = projectWithDismissed(entries, {
      dismissedErrors: new Set(['5'])
    })
    expect(view.messages.map((m) => ({ id: m.id, type: m.type }))).toEqual([
      { id: '1', type: 'text' },
      { id: '2', type: 'error_event' },
      { id: '3', type: 'text' },
      { id: '4', type: 'message' }
    ])
  })

  it('PRJ-07: dismissing a trailing error_event with folded retries clears pendingRetries without leaking', () => {
    const entriesWithNext = [
      U(1, 'first'),
      E(2, 'transient 1', 7),
      E(3, 'transient 2', 7),
      E(4, 'final fail', 7),
      U(5, 'next'),
      A(6, [text('ok')], 0, { task: 8 })
    ]

    // 未 dismiss 时，E(4) 承载前两条折叠重试计数
    const before = projectWithDismissed(entriesWithNext)
    const err4 = before.messages.find((m) => m.id === '4')
    expect(err4?.type).toBe('error_event')
    expect(err4?.metadata).toEqual({ retried: { count: 2, lastError: 'transient 2' } })

    // dismiss E(4) 后，E(2)/E(3)/E(4) 都不渲染，且 pendingRetries 不泄漏到后续消息或 liveCard
    const after = projectWithDismissed(entriesWithNext, {
      dismissedErrors: new Set(['4']),
      runState: 'busy',
      live: {
        run: { taskId: 8 },
        generation: {
          message: {
            role: 'assistant',
            content: [text('streaming')],
            model: 'm',
            provider: 'p',
            timestamp: 10
          }
        }
      }
    })
    expect(after.messages.map((m) => m.id)).toEqual(['1', '5', '6'])
    const msg6 = after.messages.find((m) => m.id === '6')
    expect(msg6?.metadata).not.toHaveProperty('retried')
    expect(after.live?.message.metadata).toEqual({})
  })

  it('PRJ-08: ProjectionMemo invalidates on dismissedErrors changes (including in-place Set mutation) and reuses when equal', () => {
    const memo = new ProjectionMemo()
    const entries = [U(1, 'hi'), E(2, 'err')]
    const mutableSet = new Set<string>()

    const v1 = projectWithDismissed(entries, { memo, dismissedErrors: mutableSet })
    expect(v1.messages.map((m) => m.id)).toEqual(['1', '2'])
    expect(memo.stats.historyReused).toBe(false)

    // 换一个内容相同的 Set：命中历史缓存
    const v2 = projectWithDismissed(entries, { memo, dismissedErrors: new Set<string>() })
    expect(memo.stats.historyReused).toBe(true)
    expect(v2.messages).toBe(v1.messages)

    // 原地 mutate 同一个 Set：必须使缓存失效并产出新 messages
    mutableSet.add('2')
    const v3 = projectWithDismissed(entries, { memo, dismissedErrors: mutableSet })
    expect(memo.stats.historyReused).toBe(false)
    expect(v3.messages).not.toBe(v1.messages)
    expect(v3.messages.map((m) => m.id)).toEqual(['1'])

    // 再次传入内容等值的新 Set：再次命中缓存
    const v4 = projectWithDismissed(entries, { memo, dismissedErrors: new Set(['2']) })
    expect(memo.stats.historyReused).toBe(true)
    expect(v4.messages).toBe(v3.messages)
  })

  it('PRJ-09: SessionProjector side-channel refreshes dismissedErrors live and matches remount & viewSnapshot', async () => {
    const t = await makeHost()
    const session = await t.open()
    await primeRoot(session, t.kit)

    t.kit.queue(modelError('boom-side-channel'))
    const result = await session.submitUser('trigger error')
    expect(result).toMatchObject({ code: 'model_error' })

    const projector = await session.projector()
    const handle = projector.acquire()
    try {
      const errorMsg = handle.state.value.messages.find((m) => m.type === 'error_event')
      expect(errorMsg).toBeDefined()
      const errorId = errorMsg!.id

      // 通过 DisplayDoc.dismissedErrors 更新（旁路应触发微任务刷新）
      const conv = await session.currentConversation()
      await session.harness.commit(async (tx) => {
        const doc = await tx.doc(DisplayDoc, conv.id)
        doc.dismissedErrors = { [errorId]: true }
      }, BG)

      await waitFor(() => !handle.state.value.messages.some((m) => m.id === errorId))
      const liveView = handle.state.value
      expect(liveView.messages.some((m) => m.id === errorId)).toBe(false)

      // 销毁后重新挂载以及 viewSnapshot() 与实时视图逐字段一致
      handle.release()
      expect(projector.disposed).toBe(true)

      const remounted = await freshMount(session)
      expect(remounted).toStrictEqual(liveView)

      const snapshot = await session.viewSnapshot()
      expect(snapshot).toStrictEqual(liveView)
    } finally {
      handle.release()
    }
  })
})
