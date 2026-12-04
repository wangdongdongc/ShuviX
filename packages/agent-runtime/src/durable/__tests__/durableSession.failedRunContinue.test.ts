/**
 * 报错/中断后的运行时续跑逻辑测试（RUN-01 ~ RUN-10）：
 *  - model_error 后 continue() 复用上下文、不写假用户消息、隐藏旧错误并持久化
 *  - 连续多次失败续跑、启动前 ensureAgent 拒绝（no_model）不误隐藏旧错误
 *  - 纯空闲与不可续跑失败原因的严格 no-op 契约
 *  - 历史旧错误不被误隐藏、interrupted 回归、closed 返回、deferredNotices 送达
 */
import { InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, UserEntry } from '@earendil-works/pi-durable'
import { describe, expect, it } from 'vitest'
import { backgroundContext as BG } from '../context'
import { DisplayDoc, SessionStateDoc, type DeferredNotice } from '../docs'
import type { DurableSession } from '../durableSession'
import { defaultAgentConfig } from './support/agentConfig'
import { answer, callTool, held, modelError, stalled } from './support/faux'
import { makeHost, primeRoot, registerHostCleanup } from './support/host'
import { holdTool } from './support/tools'
import { allEntries, requestTexts, transcript } from './support/transcript'
import { waitFor, withTimeout } from './support/wait'

registerHostCleanup()

const TIMEOUT = 15000

async function deferredNoticesOf(session: DurableSession): Promise<DeferredNotice[]> {
  return (await session.harness.snapshot(SessionStateDoc, BG))?.deferredNotices ?? []
}

describe('DurableSession.continue() on failed runs (RUN-01 ~ RUN-10)', () => {
  it(
    'RUN-01: continues after model_error with tool round, keeps context without new user entry, hides old error',
    async () => {
      const t = await makeHost({
        tools: [holdTool('lookup', Promise.resolve(), { result: 'tool-output-42' })]
      })
      const session = await t.open()
      await primeRoot(session, t.kit)

      // 第 1 步调用工具成功，第 2 步模型报错
      t.kit.queue(callTool('lookup'), modelError('upstream 502'))
      const failed = await session.submitUser('check status')
      expect(failed).toEqual({ error: 'upstream 502', code: 'model_error' })
      expect(session.runState).toBe('idle')

      const beforeView = await session.viewSnapshot()
      expect(beforeView.run.state).toBe('idle')
      expect(beforeView.run.failure).toMatchObject({ reason: 'model_error' })
      const trailingError = beforeView.messages.at(-1)
      expect(trailingError?.type).toBe('error_event')
      expect(trailingError?.content).toBe('upstream 502')

      const conv = await session.currentConversation()
      const userCountBefore = (await allEntries(conv)).filter(
        (e) => e.kind === UserEntry.kind
      ).length

      // 点击「继续」后成功回复
      t.kit.queue(answer('all clear after retry'))
      const resumed = await withTimeout(session.continue(), 5000, 'continue after model_error')
      expect(resumed).toEqual({})

      // ① 未插入新的 pi.user 条目
      const userCountAfter = (await allEntries(conv)).filter(
        (e) => e.kind === UserEntry.kind
      ).length
      expect(userCountAfter).toBe(userCountBefore)

      // ② 模型收到的上下文保留本轮已有用户消息与工具调用结果
      const continueRequest = requestTexts(t.kit, 2)
      expect(continueRequest).toContain('user:check status')
      expect(continueRequest).toContain('toolResult:tool-output-42')

      // ③ 原 error_event 从视图消失；④ 显示新助手回复且 run.failure 清除
      const afterView = await session.viewSnapshot()
      expect(afterView.run).toEqual({ state: 'idle' })
      expect(afterView.messages.some((m) => m.id === trailingError!.id)).toBe(false)
      expect(afterView.messages.some((m) => m.type === 'error_event')).toBe(false)
      const lastMsg = afterView.messages.at(-1)
      expect(lastMsg?.role).toBe('assistant')
      expect(lastMsg?.content).toBe('all clear after retry')
    },
    TIMEOUT
  )

  it(
    'RUN-02: dismissed error stays hidden after closing and reopening the session',
    async () => {
      const first = await makeHost()
      const session = await first.open()
      await primeRoot(session, first.kit)

      first.kit.queue(modelError('transient fail'))
      expect(await session.submitUser('hello')).toEqual({
        error: 'transient fail',
        code: 'model_error'
      })
      const errId = (await session.viewSnapshot()).messages.find(
        (m) => m.type === 'error_event'
      )?.id
      expect(errId).toBeDefined()

      first.kit.queue(answer('recovered'))
      expect(await session.continue()).toEqual({})

      // 关闭并基于同一存储重启打开
      const second = await first.restart()
      const reopened = await second.open()

      const snap = await reopened.viewSnapshot()
      expect(snap.messages.some((m) => m.id === errId)).toBe(false)
      expect(snap.messages.some((m) => m.type === 'error_event')).toBe(false)
      expect(snap.messages.at(-1)?.content).toBe('recovered')

      const projector = await reopened.projector()
      const handle = projector.acquire()
      try {
        expect(handle.state.value.messages.some((m) => m.id === errId)).toBe(false)
        expect(handle.state.value).toStrictEqual(snap)
      } finally {
        handle.release()
      }
    },
    TIMEOUT
  )

  it(
    'RUN-03: repeated failure on continue hides first error, shows second, then hides both on success',
    async () => {
      const t = await makeHost()
      const session = await t.open()
      await primeRoot(session, t.kit)

      // 第 1 次 model_error
      t.kit.queue(modelError('error-one'))
      expect(await session.submitUser('work')).toEqual({ error: 'error-one', code: 'model_error' })
      const err1Id = (await session.viewSnapshot()).messages.at(-1)!.id

      // 第 1 次 continue → 第 2 次 model_error（不同文案）
      t.kit.queue(modelError('error-two'))
      expect(await session.continue()).toEqual({})
      const midView = await session.viewSnapshot()
      expect(midView.run.state).toBe('idle')
      expect(midView.run.failure).toMatchObject({ reason: 'model_error' })
      expect(midView.messages.some((m) => m.id === err1Id)).toBe(false)
      const err2 = midView.messages.at(-1)
      expect(err2?.type).toBe('error_event')
      expect(err2?.content).toBe('error-two')
      expect(err2?.id).not.toBe(err1Id)

      // 第 2 次 continue → 成功，两条旧错误均隐藏
      t.kit.queue(answer('finally succeeded'))
      expect(await session.continue()).toEqual({})
      const finalView = await session.viewSnapshot()
      expect(finalView.run).toEqual({ state: 'idle' })
      expect(finalView.messages.some((m) => m.type === 'error_event')).toBe(false)
      expect(finalView.messages.at(-1)?.content).toBe('finally succeeded')
    },
    TIMEOUT
  )

  it(
    'RUN-04: refusal before submit (no_model) does not dismiss old error and succeeds after fixing model',
    async () => {
      const config = defaultAgentConfig()
      const first = await makeHost({ agentConfig: () => config })
      const session = await first.open()
      await primeRoot(session, first.kit)

      first.kit.queue(modelError('first boom'))
      expect(await session.submitUser('hello')).toEqual({
        error: 'first boom',
        code: 'model_error'
      })

      // 重启后锁被清理，此时将模型置为无效（ensureAgent 拒绝并返回 no_model）
      const second = await first.restart({
        agentConfig: () => config
      })
      config.model = undefined
      const reopened = await second.open()
      expect(reopened.lock).toBeUndefined()

      const beforeView = await reopened.viewSnapshot()
      expect(beforeView.run.failure).toMatchObject({ reason: 'model_error' })
      const errMsg = beforeView.messages.find((m) => m.type === 'error_event')
      expect(errMsg).toBeDefined()

      const refused = await reopened.continue()
      expect(refused).toMatchObject({ error: expect.any(String), code: 'no_model' })

      // 不写入 DisplayDoc.dismissedErrors，原 error_event 与 run.failure 均保留
      const conv = await reopened.currentConversation()
      const displayDoc = await reopened.harness.snapshot(DisplayDoc, conv.id, BG)
      expect(displayDoc?.dismissedErrors).toBeUndefined()
      const stillFailed = await reopened.viewSnapshot()
      expect(stillFailed.run.failure).toMatchObject({ reason: 'model_error' })
      expect(stillFailed.messages.some((m) => m.id === errMsg!.id)).toBe(true)

      // 修复模型配置后再次 continue() 成功续跑
      config.model = { provider: 'faux', modelId: 'faux-1' }
      second.kit.queue(answer('fixed and resumed'))
      expect(await reopened.continue()).toEqual({})

      const afterView = await reopened.viewSnapshot()
      expect(afterView.run).toEqual({ state: 'idle' })
      expect(afterView.messages.some((m) => m.id === errMsg!.id)).toBe(false)
      expect(afterView.messages.at(-1)?.content).toBe('fixed and resumed')
    },
    TIMEOUT
  )

  it(
    'RUN-05: pure idle session without runFailure is a strict no-op',
    async () => {
      const t = await makeHost()
      const session = await t.open()
      expect(session.lock).toBeUndefined()
      expect(session.isInterrupted()).toBe(false)

      const conv = await session.currentConversation()
      const entriesBefore = await allEntries(conv)
      const displayBefore = await session.harness.snapshot(DisplayDoc, conv.id, BG)

      expect(await session.continue()).toEqual({})
      expect(t.kit.callCount).toBe(0)
      expect(session.lock).toBeUndefined()
      expect(await allEntries(conv)).toEqual(entriesBefore)
      expect(await session.harness.snapshot(DisplayDoc, conv.id, BG)).toEqual(displayBefore)
    },
    TIMEOUT
  )

  it(
    'RUN-06: idle session with non-resumable runFailure reason is a strict no-op',
    async () => {
      for (const reason of ['nothing_to_answer', 'reset', 'orphaned'] as const) {
        const t = await makeHost()
        const session = await t.open()
        const conv = await session.currentConversation()
        await session.harness.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, conv.id)
          live.runFailure = { reason, detail: `detail-${reason}` } as never
        }, BG)

        expect(await session.continue(), reason).toEqual({})
        expect(t.kit.callCount, reason).toBe(0)
        expect(session.lock, reason).toBeUndefined()
        const displayDoc = await session.harness.snapshot(DisplayDoc, conv.id, BG)
        expect(displayDoc?.dismissedErrors, reason).toBeUndefined()
      }
    },
    TIMEOUT
  )

  it(
    'RUN-07: historical error_event from an earlier turn is not dismissed when continuing a later failure',
    async () => {
      const t = await makeHost()
      const session = await t.open()
      await primeRoot(session, t.kit)

      // 第 1 轮出错（保留在历史中）
      t.kit.queue(modelError('old turn error'))
      expect(await session.submitUser('turn 1')).toEqual({
        error: 'old turn error',
        code: 'model_error'
      })
      const oldErrId = (await session.viewSnapshot()).messages.find(
        (m) => m.type === 'error_event'
      )!.id

      // 用户发第 2 轮消息并成功回复
      t.kit.queue(answer('turn 2 ok'))
      expect(await session.submitUser('turn 2')).toEqual({})

      // 第 3 轮再次出错
      t.kit.queue(modelError('turn 3 error'))
      expect(await session.submitUser('turn 3')).toEqual({
        error: 'turn 3 error',
        code: 'model_error'
      })
      const latestErrId = (await session.viewSnapshot()).messages.at(-1)!.id
      expect(latestErrId).not.toBe(oldErrId)

      // continue() 只隐藏本轮末尾错误，不影响第 1 轮的历史 error_event
      t.kit.queue(answer('turn 3 recovered'))
      expect(await session.continue()).toEqual({})

      const view = await session.viewSnapshot()
      expect(view.messages.some((m) => m.id === oldErrId)).toBe(true)
      expect(view.messages.some((m) => m.id === latestErrId)).toBe(false)
      expect(view.messages.at(-1)?.content).toBe('turn 3 recovered')
    },
    TIMEOUT
  )

  it(
    'RUN-08: regression — interrupted session after process restart still resumes via resumeWork',
    async () => {
      const first = await makeHost()
      const session = await first.open()
      await primeRoot(session, first.kit)

      const stall = stalled()
      first.kit.queue(stall.step)
      const pending = session.submitUser('in-flight')
      await stall.reached
      await withTimeout(first.host.closeAll(), 5000, 'closeAll')
      expect(await pending).toEqual({ error: expect.any(String), code: 'closed' })

      const second = await first.restart()
      const reopened = await second.open()
      expect(reopened.isInterrupted()).toBe(true)

      second.kit.queue(answer('resumed after restart'))
      expect(await withTimeout(reopened.continue(), 5000, 'continue interrupted')).toEqual({})
      expect(reopened.isInterrupted()).toBe(false)
      expect(await transcript(await reopened.currentConversation())).toEqual([
        'pi.user:in-flight',
        'pi.assistant:resumed after restart'
      ])
    },
    TIMEOUT
  )

  it(
    'RUN-09: calling continue() on a closed session returns { error, code: "closed" }',
    async () => {
      const t = await makeHost()
      const session = await t.open()
      await t.host.closeAll()
      expect(session.closed).toBe(true)
      expect(await session.continue()).toEqual({ error: expect.any(String), code: 'closed' })
    },
    TIMEOUT
  )

  it(
    'RUN-10: deferredNotices are flushed and delivered when continuing a failed run',
    async () => {
      const t = await makeHost()
      const session = await t.open()
      await primeRoot(session, t.kit)

      // 制造失败且收件箱留着一条 followUp，使 writeNotice 走推迟路径（deferred）
      const run = held(modelError('boom-with-inbox'))
      t.kit.queue(run.step)
      const failed = session.submitUser('u-fail')
      await run.reached
      const leftover = session.submitUser('F', { whenBusy: 'followUp' })
      await waitFor(async () => {
        const inbox = await session.harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BG)
        return (inbox?.items.length ?? 0) === 1
      })
      run.release()
      expect(await failed).toEqual({ error: 'boom-with-inbox', code: 'model_error' })

      // 写一条系统通知：因收件箱非空而被推迟进 SessionStateDoc.deferredNotices
      const noticeRes = await session.writeNotice({
        text: 'deferred-notice-body',
        kind: 'background',
        requestId: 'dn-1'
      })
      expect(noticeRes.status).toBe('deferred')
      expect((await deferredNoticesOf(session)).map((n) => n.text)).toEqual([
        'deferred-notice-body'
      ])

      // 续跑：推迟通知被送达并清空，不丢失
      t.kit.queue(answer('continued-reply'), answer('follow-up-reply'))
      expect(await withTimeout(session.continue(), 5000, 'continue with deferred')).toEqual({})
      await withTimeout(leftover, 5000, 'leftover followUp')

      expect(await deferredNoticesOf(session)).toEqual([])
      const lines = await transcript(await session.currentConversation())
      expect(lines).toContain('shuvix.notice:deferred-notice-body')
    },
    TIMEOUT
  )
})
