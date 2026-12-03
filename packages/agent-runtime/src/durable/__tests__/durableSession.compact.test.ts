/**
 * 手动触发上下文压缩（`DurableSession.compact`）：
 *
 *   TC-10 正常路径（无参数 / 带重点）：返回 { ok: true }，压缩请求不含/含 trim 后的重点；期间 busy，完成后 idle 且出现 pi.compaction
 *   TC-11 拒绝 nothing_to_compact：空对话或未达 keepRecentTokens 切点时不触发模型摘要调用
 *   TC-12 拒绝 busy：生成任务运行中调用 compact() 返回 busy，不打断正在运行的生成
 *   TC-13 拒绝 already_compacting 与并发重入：已有未中止的 pi.compaction 或两个 compact() 并发调用
 *   TC-14 拒绝 interrupted：会话中断态调用 compact() 返回 interrupted 且不开启调度器
 *   TC-15 拒绝 no_model / closed / error：无可用模型、已关闭/途中关闭、底层非关闭异常
 *   TC-16 手动压缩可被 abort() 中止：终止压缩任务、不写入新 pi.compaction、历史完整、恢复 idle
 */
import { CompactionEntry, type EntryRecord } from '@earendil-works/pi-durable'
import { describe, expect, it, vi } from 'vitest'
import { backgroundContext as BG } from '../context'
import type { DurableSession } from '../durableSession'
import { answer, held, stalled } from './support/faux'
import { testProfile } from './support/agentConfig'
import { makeHost, primeRoot, registerHostCleanup, type TestHost } from './support/host'
import { allEntries, requestTexts } from './support/transcript'
import { waitFor, withTimeout } from './support/wait'

registerHostCleanup()

const TIMEOUT = 25000
const SETTINGS = {
  retry: { enabled: false },
  compaction: { enabled: false, keepRecentTokens: 200 }
} as const

const big = (tag: string): string => `${tag} ${'details '.repeat(150)}`

async function send(
  t: TestHost,
  session: DurableSession,
  text: string,
  reply: string
): Promise<void> {
  t.kit.queue(answer(reply))
  expect(await session.submitUser(text)).toEqual({})
}

async function seedCompactable(t: TestHost, session: DurableSession): Promise<void> {
  await send(t, session, 'u1', 'a1')
  await send(t, session, 'u1b', 'a1b')
  await send(t, session, big('u2'), 'a2')
}

async function compactionEntries(session: DurableSession): Promise<EntryRecord[]> {
  return (await allEntries(await session.currentConversation())).filter(
    (e) => e.kind === CompactionEntry.kind
  )
}

async function openSession(
  options: Parameters<typeof makeHost>[0] = {}
): Promise<{ t: TestHost; session: DurableSession }> {
  const t = await makeHost({
    settingsOverrides: SETTINGS,
    ...options
  })
  const session = await t.open('s1')
  await primeRoot(session, t.kit)
  return { t, session }
}

describe('DurableSession.compact', () => {
  it(
    'TC-10 正常路径（无参数 / 带重点）：返回 { ok: true }，请求不含/含 trim 后重点，期间 busy，完成后 idle 且出现 pi.compaction',
    async () => {
      const { t, session } = await openSession()
      await seedCompactable(t, session)

      // 1) 无参数压缩
      const hold1 = held(answer('SUMMARY-1'))
      t.kit.queue(hold1.step)
      expect(await session.compact()).toEqual({ ok: true })
      await hold1.reached
      expect(session.runState).toBe('busy')
      const req1Text = requestTexts(t.kit, t.kit.requests.length - 1).join('\n')
      expect(req1Text).not.toContain('保留结论')
      hold1.release()
      await waitFor(() => session.runState === 'idle', 5000, 'idle after compact 1')

      const afterFirst = await compactionEntries(session)
      expect(afterFirst).toHaveLength(1)
      const ctxAfterFirst = await (await session.currentConversation()).context(BG)
      expect(ctxAfterFirst.head?.kind).toBe(CompactionEntry.kind)

      // 2) 带保留重点（含前后空白，应 trim）
      await send(t, session, big('u3'), 'a3')
      const hold2 = held(answer('SUMMARY-2'))
      t.kit.queue(hold2.step)
      expect(await session.compact({ instructions: '  保留结论  ' })).toEqual({ ok: true })
      await hold2.reached
      expect(session.runState).toBe('busy')
      const req2Text = requestTexts(t.kit, t.kit.requests.length - 1).join('\n')
      expect(req2Text).toContain('保留结论')
      expect(req2Text).not.toContain('  保留结论  ')
      hold2.release()
      await waitFor(() => session.runState === 'idle', 5000, 'idle after compact 2')

      expect(await compactionEntries(session)).toHaveLength(2)
    },
    TIMEOUT
  )

  it(
    'TC-11 拒绝 nothing_to_compact：空对话或上下文未达 keepRecentTokens 切点时不触发模型摘要调用',
    async () => {
      // 空对话
      const tEmpty = await makeHost({ settingsOverrides: SETTINGS })
      const emptySession = await tEmpty.open('s-empty')
      expect(await emptySession.compact()).toEqual({ ok: false, reason: 'nothing_to_compact' })
      expect(tEmpty.kit.callCount).toBe(0)

      // 已有条目但总 token 未达 keepRecentTokens 切点
      const { t, session } = await openSession({
        settingsOverrides: {
          retry: { enabled: false },
          compaction: { enabled: false, keepRecentTokens: 5000 }
        }
      })
      await send(t, session, 'short u1', 'short a1')
      const callsBefore = t.kit.callCount
      expect(await session.compact()).toEqual({ ok: false, reason: 'nothing_to_compact' })
      expect(t.kit.callCount).toBe(callsBefore)
    },
    TIMEOUT
  )

  it(
    'TC-12 拒绝 busy：正在运行的生成任务期间调用 compact() 返回 busy，不打断正在运行的生成',
    async () => {
      const { t, session } = await openSession()
      await seedCompactable(t, session)

      const hold = held(answer('ongoing-reply'))
      t.kit.queue(hold.step)
      const ongoing = session.submitUser('still running')
      await hold.reached
      expect(session.runState).toBe('busy')

      expect(await session.compact()).toEqual({ ok: false, reason: 'busy' })

      hold.release()
      expect(await withTimeout(ongoing, 5000, 'ongoing submitUser')).toEqual({})
      expect(session.runState).toBe('idle')
      const msgs = (await session.viewSnapshot()).messages
      expect(msgs.at(-1)?.content).toBe('ongoing-reply')
      expect(await compactionEntries(session)).toHaveLength(0)
    },
    TIMEOUT
  )

  it(
    'TC-13 拒绝 already_compacting 与并发重入',
    async () => {
      const { t, session } = await openSession()
      await seedCompactable(t, session)

      // 场景 1：已有未中止的 pi.compaction 任务正在运行
      const hold1 = held(answer('SUMMARY-1'))
      t.kit.queue(hold1.step)
      expect(await session.compact()).toEqual({ ok: true })
      await hold1.reached
      expect(await session.compact()).toEqual({ ok: false, reason: 'already_compacting' })
      hold1.release()
      await waitFor(() => session.runState === 'idle', 5000, 'idle after first compaction')

      // 场景 2：两个 compact() 并发调用，第二个返回 already_compacting
      await send(t, session, big('u3'), 'a3')
      const hold2 = held(answer('SUMMARY-2'))
      t.kit.queue(hold2.step)
      const [first, second] = await Promise.all([session.compact(), session.compact()])
      expect([first, second]).toEqual([{ ok: true }, { ok: false, reason: 'already_compacting' }])
      await hold2.reached
      hold2.release()
      await waitFor(() => session.runState === 'idle', 5000, 'idle after concurrent compaction')
    },
    TIMEOUT
  )

  it(
    'TC-14 拒绝 interrupted：中断态调用 compact() 返回 interrupted 且不开启调度器',
    async () => {
      const first = await makeHost({ settingsOverrides: SETTINGS })
      const s1 = await first.open('s1')
      await primeRoot(s1, first.kit)
      await seedCompactable(first, s1)
      const stall = stalled()
      first.kit.queue(stall.step)
      const pending = s1.submitUser('interrupted-turn')
      await stall.reached
      await withTimeout(first.host.closeAll(), 5000, 'closeAll')
      await pending

      const restarted = await first.restart({ settingsOverrides: SETTINGS })
      const reopened = await restarted.open('s1')
      expect(reopened.runState).toBe('interrupted')
      expect((await reopened.harness.inspect(BG)).scheduling).toBe('paused')

      expect(await reopened.compact()).toEqual({ ok: false, reason: 'interrupted' })
      expect((await reopened.harness.inspect(BG)).scheduling).toBe('paused')
      expect(restarted.kit.callCount).toBe(0)
    },
    TIMEOUT
  )

  it(
    'TC-15 拒绝 no_model / closed / error',
    async () => {
      // 1) no_model：存储已有历史条目，但重开后未配置可用模型
      const first = await makeHost({ settingsOverrides: SETTINGS })
      const s1 = await first.open('s1')
      await primeRoot(s1, first.kit)
      await seedCompactable(first, s1)
      await first.host.closeAll()

      const noModelHost = await first.restart({
        settingsOverrides: SETTINGS,
        agentConfig: { profile: testProfile() }
      })
      const sNoModel = await noModelHost.open('s1')
      const noModelResult = await sNoModel.compact()
      expect(noModelResult).toMatchObject({ ok: false, reason: 'no_model' })
      expect('error' in noModelResult && typeof noModelResult.error === 'string').toBe(true)

      // 2) closed（已关闭）
      const { t: tClosed, session: sClosed } = await openSession()
      await seedCompactable(tClosed, sClosed)
      await tClosed.host.close('s1')
      expect(await sClosed.compact()).toEqual({ ok: false, reason: 'closed' })

      // 3) closed（调用途中关闭）
      const { t: tMidClose, session: sMidClose } = await openSession()
      await seedCompactable(tMidClose, sMidClose)
      const origConvMid = sMidClose.currentConversation.bind(sMidClose)
      vi.spyOn(sMidClose, 'currentConversation').mockImplementationOnce(async () => {
        const conv = await origConvMid()
        const origCompact = conv.compact.bind(conv)
        vi.spyOn(conv, 'compact').mockImplementationOnce(async (...args) => {
          await sMidClose.harness.close(BG)
          return origCompact(...args)
        })
        return conv
      })
      expect(await sMidClose.compact()).toEqual({ ok: false, reason: 'closed' })

      // 4) error（底层抛出非关闭异常）
      const { t: tErr, session: sErr } = await openSession()
      await seedCompactable(tErr, sErr)
      const origConvErr = sErr.currentConversation.bind(sErr)
      vi.spyOn(sErr, 'currentConversation').mockImplementationOnce(async () => {
        const conv = await origConvErr()
        vi.spyOn(conv, 'compact').mockRejectedValueOnce(new Error('compaction backend failed'))
        return conv
      })
      expect(await sErr.compact()).toEqual({
        ok: false,
        reason: 'error',
        error: 'compaction backend failed'
      })
    },
    TIMEOUT
  )

  it(
    'TC-16 手动压缩可被 abort() 中止：终止任务、不写新 pi.compaction、原历史完整、恢复 idle',
    async () => {
      const { t, session } = await openSession()
      await seedCompactable(t, session)
      const beforeMessages = (await session.viewSnapshot()).messages

      const stall = stalled()
      t.kit.queue(stall.step)
      expect(await session.compact()).toEqual({ ok: true })
      await stall.reached
      expect(session.runState).toBe('busy')

      await withTimeout(session.abort(), 5000, 'abort manual compaction')
      await waitFor(() => session.runState === 'idle', 5000, 'idle after abort')

      expect(await compactionEntries(session)).toHaveLength(0)
      expect((await session.viewSnapshot()).messages).toStrictEqual(beforeMessages)
    },
    TIMEOUT
  )
})
